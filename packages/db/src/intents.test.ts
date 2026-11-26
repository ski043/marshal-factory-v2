import { agentQuestionId, factoryEventId, factoryQuestionId, type JobId, RepoFullName, reportMoveId, SandboxId, SnapshotId, type TurnId } from "@factory/core";
import { type ParsedLine, prFailed } from "@factory/events";
import { describeDb, freshDatabase, NO_LIMIT, started, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { recordIntent } from "./intents";
import { claimJob } from "./jobs";
import { migrate } from "./migrate";
import { createDatabase, type Database } from "./pool";
import { readStream } from "./read";
import { jobs } from "./schema";
import { moveStage } from "./stage";
import { insertEvents } from "./store";
import { attemptStream, jobStream } from "./streams";
import { appendTurnLines } from "./turn-log";
import { loadTurnProgress, recordTurnFact, type TurnFact } from "./turns";

const sandboxId = SandboxId.parse("sbx-intent1");

describeDb("recordIntent answers on Postgres", () => {
  let database: TestDatabase;
  let pg: Database;

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 6);
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  async function waitingJob() {
    const c = started(await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Rename the key", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, NO_LIMIT));
    for (const fact of [
      { kind: "sandbox_reserved", name: "fx-intent" },
      { kind: "sandbox_attached", name: "fx-intent", sandboxId, snapshotId: SnapshotId.parse("snp-intent1") },
      { kind: "workspace_prepared", path: "/workspace/intent", baseSha: "d".repeat(40), mode: "clone" },
      { kind: "turn_started", runId: "trn-1", sandboxId, deadline: new Date(Date.now() + 60_000) },
    ] satisfies TurnFact[]) {
      await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), fact);
    }
    const lines: ParsedLine[] = [
      { kind: "event", seq: 1, event: { type: "session.ready", payload: { harness: "claude", harness_version: "1", session_id: "ses-1", resumed: false, mode: "m" } } },
      { kind: "event", seq: 2, event: { type: "stage.reported", payload: { stage: "waiting", summary: "two names fit", question: { text: "Which name?", options: ["max_items", "limit"] } } } },
    ];
    await pg.db.transaction(async (tx) => {
      const rows = await appendTurnLines(tx, { job: c.job, turn: c.turn }, lines);
      const report = rows.at(-1)!;
      await moveStage(tx, c.job, { stage: "waiting", at: report.createdAt, eventId: reportMoveId(c.turn, report.seq) });
    });
    await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), { kind: "turn_ended", outcome: "done", lastSeq: 2, costUsd: null });
    return { ...c, question: agentQuestionId(c.turn as TurnId, 2) };
  }

  const answer = (option: number | null, text: string) => ({ kind: "answer" as const, option, text, by: "owner", requestId: randomUUID() });
  const answers = async (job: JobId) => (await readStream(pg.db, jobStream(job))).filter((e) => e.type === "answer.recorded");

  test("a second answer returns already_answered with the first text", async () => {
    const w = await waitingJob();
    const [row] = await pg.db.select({ stage: jobs.stage, question: jobs.question }).from(jobs).where(eq(jobs.id, w.job));
    expect(row).toMatchObject({ stage: "waiting", question: { id: w.question, source: "agent", options: ["max_items", "limit"] } });

    const first = await recordIntent(pg.db, w.job, { ...answer(1, "keep it short"), questionId: w.question });
    expect(first).toEqual({ ok: true, intent: `answer:${w.job}:${w.question}` });
    const second = await recordIntent(pg.db, w.job, { ...answer(0, "the other one"), questionId: w.question });
    expect(second).toEqual({ ok: false, refusal: "already_answered", answer: { questionId: w.question, option: 1, text: "keep it short", by: "owner" } });
    expect(await answers(w.job)).toHaveLength(1);

    const racing = await waitingJob();
    const both = await Promise.all([0, 1].map((option) => recordIntent(pg.db, racing.job, { ...answer(option, ""), questionId: racing.question })));
    expect(both.filter((r) => r.ok), "two tabs answering at once record one answer").toHaveLength(1);
    expect(both.filter((r) => !r.ok && r.refusal === "already_answered")).toHaveLength(1);
    expect(await answers(racing.job)).toHaveLength(1);
  });

  test("an answer after the stage left waiting is question_closed", async () => {
    const w = await waitingJob();
    expect(await pg.db.transaction((tx) => moveStage(tx, w.job, { stage: "implementing", at: new Date(), eventId: reportMoveId(w.turn, 9) }))).toMatchObject({ outcome: "apply" });
    expect(await recordIntent(pg.db, w.job, { ...answer(0, ""), questionId: w.question })).toEqual({ ok: false, refusal: "question_closed" });
    expect(await answers(w.job)).toEqual([]);

    const other = await waitingJob();
    const [row] = await pg.db.select({ stage: jobs.stage }).from(jobs).where(eq(jobs.id, other.job));
    expect(row?.stage).toBe("waiting");
    const stale = agentQuestionId(other.turn as TurnId, 1);
    expect(await recordIntent(pg.db, other.job, { ...answer(0, ""), questionId: stale }), "a question that is not the open one is closed").toEqual({ ok: false, refusal: "question_closed" });
  });

  test("an option the question never offered is refused as not_an_option and records nothing", async () => {
    const w = await waitingJob();
    expect(await recordIntent(pg.db, w.job, { ...answer(2, ""), questionId: w.question })).toEqual({ ok: false, refusal: "not_an_option" });
    expect(await answers(w.job)).toEqual([]);
    expect(await recordIntent(pg.db, w.job, { ...answer(1, ""), questionId: w.question }), "the question stays open for a real option").toMatchObject({ ok: true });

    const c = started(await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Explain", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, NO_LIMIT));
    await pg.db.transaction(async (tx) => {
      const [row] = await insertEvents(tx, attemptStream(c.job, c.attempt), [{ type: prFailed, source: "test", payload: { turn_id: c.turn, reason: "no_changes", detail: "none" } }]);
      await moveStage(tx, c.job, { stage: "waiting", at: row!.createdAt, eventId: factoryEventId("pr_result", "waiting", c.turn) });
    });
    const refusal = { ...answer(0, ""), questionId: factoryQuestionId(c.turn) };
    expect(await recordIntent(pg.db, c.job, refusal), "the factory's question offers no options").toEqual({ ok: false, refusal: "not_an_option" });
  });
});

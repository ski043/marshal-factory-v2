import { actorOf, agentQuestionId, boardCard, factoryEventId, inboxItemOf, ItemKey, jobActions, factoryQuestionId, type JobId, principalOf, RepoFullName, reportMoveId, SandboxId, settleMoveId, SnapshotId, type TurnId } from "@factory/core";
import { type ParsedLine, prFailed } from "@factory/events";
import { describeDb, freshDatabase, NO_LIMIT, started, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { loadBoardRow } from "./board";
import { recordIntent, submitIntent } from "./intents";
import { loadJobProgress, recordJobFact } from "./job-progress";
import { claimJob } from "./jobs";
import { migrate } from "./migrate";
import { createDatabase, type Database } from "./pool";
import { readStream } from "./read";
import { retryFailedJob } from "./retry-fixture";
import { jobs } from "./schema";
import { moveStage } from "./stage";
import { insertEvents } from "./store";
import { attemptStream, jobStream } from "./streams";
import { appendTurnLines } from "./turn-log";
import { loadTurnProgress, recordTurnFact, type TurnFact } from "./turns";

const OWNER = { actor: actorOf("owner"), role: "owner" } as const;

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

  const answer = (option: number | null, text: string) => ({ kind: "answer" as const, option, text, requestId: randomUUID() });
  const answers = async (job: JobId) => (await readStream(pg.db, jobStream(job))).filter((e) => e.type === "answer.recorded");

  test("a second answer returns already_answered with the first text", async () => {
    const w = await waitingJob();
    const [row] = await pg.db.select({ stage: jobs.stage, question: jobs.question }).from(jobs).where(eq(jobs.id, w.job));
    expect(row).toMatchObject({ stage: "waiting", question: { id: w.question, source: "agent", options: ["max_items", "limit"] } });

    const first = await recordIntent(pg.db, OWNER, w.job, { ...answer(1, "keep it short"), questionId: w.question });
    expect(first).toEqual({ ok: true, intent: `answer:${w.job}:${w.question}` });
    const second = await recordIntent(pg.db, OWNER, w.job, { ...answer(0, "the other one"), questionId: w.question });
    expect(second).toEqual({ ok: false, refusal: "already_answered", answer: { questionId: w.question, option: 1, text: "keep it short", by: "user:owner" } });
    expect(await answers(w.job)).toHaveLength(1);

    const racing = await waitingJob();
    const both = await Promise.all([0, 1].map((option) => recordIntent(pg.db, OWNER, racing.job, { ...answer(option, ""), questionId: racing.question })));
    expect(both.filter((r) => r.ok), "two tabs answering at once record one answer").toHaveLength(1);
    expect(both.filter((r) => !r.ok && r.refusal === "already_answered")).toHaveLength(1);
    expect(await answers(racing.job)).toHaveLength(1);
  });

  test("an answer after the stage left waiting is question_closed", async () => {
    const w = await waitingJob();
    expect(await pg.db.transaction((tx) => moveStage(tx, w.job, { stage: "implementing", at: new Date(), eventId: reportMoveId(w.turn, 9) }))).toMatchObject({ outcome: "apply" });
    expect(await recordIntent(pg.db, OWNER, w.job, { ...answer(0, ""), questionId: w.question })).toEqual({ ok: false, refusal: "question_closed" });
    expect(await answers(w.job)).toEqual([]);

    const other = await waitingJob();
    const [row] = await pg.db.select({ stage: jobs.stage }).from(jobs).where(eq(jobs.id, other.job));
    expect(row?.stage).toBe("waiting");
    const stale = agentQuestionId(other.turn as TurnId, 1);
    expect(await recordIntent(pg.db, OWNER, other.job, { ...answer(0, ""), questionId: stale }), "a question that is not the open one is closed").toEqual({ ok: false, refusal: "question_closed" });
  });

  test("an option the question never offered is refused as not_an_option and records nothing", async () => {
    const w = await waitingJob();
    expect(await recordIntent(pg.db, OWNER, w.job, { ...answer(2, ""), questionId: w.question })).toEqual({ ok: false, refusal: "not_an_option" });
    expect(await answers(w.job)).toEqual([]);
    expect(await recordIntent(pg.db, OWNER, w.job, { ...answer(1, ""), questionId: w.question }), "the question stays open for a real option").toMatchObject({ ok: true });

    const c = started(await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Explain", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, NO_LIMIT));
    await pg.db.transaction(async (tx) => {
      const [row] = await insertEvents(tx, attemptStream(c.job, c.attempt), [{ type: prFailed, source: "test", payload: { turn_id: c.turn, reason: "no_changes", detail: "none" } }]);
      await moveStage(tx, c.job, { stage: "waiting", at: row!.createdAt, eventId: factoryEventId("pr_result", "waiting", c.turn) });
    });
    const refusal = { ...answer(0, ""), questionId: factoryQuestionId(c.turn) };
    expect(await recordIntent(pg.db, OWNER, c.job, refusal), "the factory's question offers no options").toEqual({ ok: false, refusal: "not_an_option" });
  });

  describe("controls", () => {
    const claim = async () => started(await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Add a README", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, NO_LIMIT));
    const controls = async (job: JobId) => (await readStream(pg.db, jobStream(job))).filter((e) => e.type === "control.requested");
    const stop = () => ({ kind: "stop" as const, requestId: randomUUID(), reason: "owner" as const });

    test("a second stop returns the first intent", async () => {
      const c = await claim();
      const first = await recordIntent(pg.db, OWNER, c.job, stop());
      expect(first).toEqual({ ok: true, intent: `control-stop:${c.job}` });
      expect(await recordIntent(pg.db, OWNER, c.job, stop()), "a double click with a new request id").toEqual(first);
      const racing = await Promise.all([stop(), stop(), { kind: "stop" as const, requestId: null, reason: "pr_closed" as const }].map((s) => recordIntent(pg.db, OWNER, c.job, s)));
      expect(racing).toEqual([first, first, first]);
      const [row] = await controls(c.job);
      expect(await controls(c.job), "one stop per job, ever, and the first reason wins").toHaveLength(1);
      expect(row?.payload).toMatchObject({ kind: "stop", reason: "owner", by: "user:owner" });
      expect((await pg.db.select({ at: jobs.stopRequestedAt }).from(jobs).where(eq(jobs.id, c.job)))[0]?.at).toEqual(row!.createdAt);
    });

    test("attempt 1's stop key is still control-stop:<job>, and attempt 2's is control-stop-a2:<job> and writes", async () => {
      const c = await claim();
      expect(await recordIntent(pg.db, OWNER, c.job, stop())).toEqual({ ok: true, intent: `control-stop:${c.job}` });
      await pg.db.transaction((tx) => moveStage(tx, c.job, { stage: "failed", at: new Date(), eventId: settleMoveId("stop", c.job, 1) }));
      await retryFailedJob(pg.db, c.job);
      expect(await recordIntent(pg.db, OWNER, c.job, { kind: "steer", text: "Use tabs.", requestId: randomUUID() }), "attempt 1's stop does not stop attempt 2").toMatchObject({ ok: true });
      expect(await recordIntent(pg.db, OWNER, c.job, stop())).toEqual({ ok: true, intent: `control-stop-a2:${c.job}` });
      const stops = (await controls(c.job)).filter((e) => (e.payload as { kind: string }).kind === "stop");
      expect(stops.map((e) => e.idempotencyKey)).toEqual([`control-stop:${c.job}`, `control-stop-a2:${c.job}`]);
      expect(stops[0]!.payload, "attempt 1 stays unstamped").not.toHaveProperty("attempt");
      expect(stops[1]!.payload).toMatchObject({ attempt: 2 });
      expect((await pg.db.select({ at: jobs.stopRequestedAt }).from(jobs).where(eq(jobs.id, c.job)))[0]?.at).toEqual(stops[1]!.createdAt);
      expect(await recordIntent(pg.db, OWNER, c.job, stop()), "a second stop of attempt 2 returns the first").toEqual({ ok: true, intent: `control-stop-a2:${c.job}` });
    });

    test("a control id carries the time it was recorded under the job lock, so the driver applies controls in the order they were recorded", async () => {
      const c = await claim();
      const requestIds = [randomUUID(), randomUUID(), randomUUID()];
      for (const requestId of requestIds) expect(await recordIntent(pg.db, OWNER, c.job, { kind: "steer", text: "Use two spaces.", requestId })).toMatchObject({ ok: true });
      const rows = await controls(c.job);
      const ids = rows.map((r) => (r.payload as { control_id: string }).control_id);
      expect([...ids].sort(), "name order is the order the controls were recorded in").toEqual(ids);
      for (const [i, row] of rows.entries()) expect(Number(ids[i]!.slice(0, 13)), "the id's time is read in the recording transaction").toBeGreaterThanOrEqual(row.createdAt.getTime());
      expect(await recordIntent(pg.db, OWNER, c.job, { kind: "steer", text: "again", requestId: requestIds[0]! }), "a retried request records nothing new").toEqual({ ok: true, intent: `control:${c.job}:${requestIds[0]}` });
      expect(await controls(c.job)).toHaveLength(3);
    });

    test("a waiting or stopped job takes no steer or interrupt, and a terminal job takes no stop", async () => {
      const w = await waitingJob();
      expect(await recordIntent(pg.db, OWNER, w.job, { kind: "steer", text: "go", requestId: randomUUID() })).toEqual({ ok: false, refusal: "no_control", stage: "waiting" });
      expect(await recordIntent(pg.db, OWNER, w.job, stop()), "a waiting job can still be stopped").toMatchObject({ ok: true });
      expect(await recordIntent(pg.db, OWNER, w.job, { kind: "interrupt", requestId: randomUUID() })).toEqual({ ok: false, refusal: "already_stopped" });

      const c = await claim();
      await pg.db.transaction((tx) => moveStage(tx, c.job, { stage: "failed", at: new Date(), eventId: factoryEventId("turn_failed", c.turn) }));
      expect(await recordIntent(pg.db, OWNER, c.job, stop())).toEqual({ ok: false, refusal: "no_control", stage: "failed" });
      expect(await controls(c.job)).toEqual([]);
    });
  });

  describe("dismiss", () => {
    const dismissals = async (job: JobId) => (await readStream(pg.db, jobStream(job))).filter((e) => e.type === "attention.dismissed");
    const card = async (job: JobId) => boardCard((await loadBoardRow(pg.db, job))!);
    const dismiss = (itemKey: string) => ({ kind: "dismiss" as const, itemKey: ItemKey.parse(itemKey), requestId: randomUUID() });

    test("dismiss with a stale item key returns item_changed", async () => {
      const c = started(await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Add a README", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, NO_LIMIT));
      await pg.db.transaction((tx) => moveStage(tx, c.job, { stage: "failed", at: new Date(), eventId: settleMoveId("stop", c.job, 1) }));
      const first = (await card(c.job)).acts.dismissible!;
      expect(first).toBe(ItemKey.parse(`failed:${c.job}#1:stop:${c.job}#1`));
      await retryFailedJob(pg.db, c.job);
      await pg.db.transaction((tx) => moveStage(tx, c.job, { stage: "failed", at: new Date(), eventId: settleMoveId("stop", c.job, 2) }));
      const second = (await card(c.job)).acts.dismissible!;

      expect(await recordIntent(pg.db, OWNER, c.job, dismiss(first)), "attempt 1's item is gone").toEqual({ ok: false, refusal: "item_changed" });
      expect(await dismissals(c.job)).toEqual([]);

      const recorded = await recordIntent(pg.db, OWNER, c.job, dismiss(second));
      expect(recorded).toEqual({ ok: true, intent: `dismiss:${c.job}:${second}` });
      expect(await recordIntent(pg.db, OWNER, c.job, dismiss(second)), "a second press returns the first").toEqual(recorded);
      expect((await dismissals(c.job)).map((e) => e.payload)).toEqual([expect.objectContaining({ attempt: 2, item_key: second, by: OWNER.actor })]);
      expect(inboxItemOf(await card(c.job)), "the dismissed item is hidden").toBeNull();
      expect(jobActions((await card(c.job)).acts, OWNER).retryJob, "and Retry is still offered on the job").toBe(true);
    });

    test("a question cannot be dismissed", async () => {
      const w = await waitingJob();
      const key = `question:${w.job}#1:${w.question}`;
      expect(inboxItemOf(await card(w.job))?.key).toBe(ItemKey.parse(key));
      expect(await recordIntent(pg.db, OWNER, w.job, dismiss(key))).toEqual({ ok: false, refusal: "not_allowed", dismiss: "not_offered" });
      expect(await dismissals(w.job)).toEqual([]);
    });
  });
});

describeDb("recordIntent merge approvals on Postgres", () => {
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

  const HEAD = "a".repeat(40);
  async function decidedJob(blockers: string[] = []) {
    const c = started(await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Create hello.txt", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, NO_LIMIT));
    await pg.db.update(jobs).set({ stage: "pr", prState: "open", decision: { headSha: HEAD, outcome: blockers.length ? "handover" : "would_merge", blockers, reasons: [] } }).where(eq(jobs.id, c.job));
    return c;
  }
  const approve = (job: JobId, requestId = randomUUID(), headSha = HEAD) => recordIntent(pg.db, OWNER, job, { kind: "approve_merge", headSha, requestId });
  const approvals = async (job: JobId) => (await readStream(pg.db, jobStream(job))).filter((e) => e.type === "merge.approved");

  test("a second approval while the first is open returns not_allowed", async () => {
    const c = await decidedJob();
    const results = await Promise.all([approve(c.job), approve(c.job)]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.find((r) => !r.ok)).toEqual({ ok: false, refusal: "not_allowed", merge: "not_offered" });
    expect(await approvals(c.job)).toHaveLength(1);
    const [row] = await pg.db.select({ merging: jobs.merging }).from(jobs).where(eq(jobs.id, c.job));
    expect(row?.merging).toMatch(new RegExp(`^merge:${c.job}:${HEAD}:`));
  });

  test("the same press twice records one approval, and a decision with fact blockers or another head offers no Merge", async () => {
    const c = await decidedJob();
    const requestId = randomUUID();
    expect(await approve(c.job, requestId)).toEqual({ ok: true, intent: `approve:${c.job}:${requestId}` });
    expect(await approve(c.job, requestId)).toEqual({ ok: true, intent: `approve:${c.job}:${requestId}` });
    expect(await approvals(c.job)).toHaveLength(1);
    const blocked = await decidedJob(["A check failed on the latest commit."]);
    expect(await approve(blocked.job)).toEqual({ ok: false, refusal: "not_allowed", merge: "not_offered" });
    const moved = await decidedJob();
    expect(await approve(moved.job, randomUUID(), "b".repeat(40))).toEqual({ ok: false, refusal: "not_allowed", merge: "head_moved" });
  });
});

describeDb("recordIntent beside the reactor on Postgres", () => {
  let database: TestDatabase;
  let pg: Database;

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 6);
    await pg.db.execute(sql`create function delay_merge_decided() returns trigger language plpgsql as $$
      begin if new.type = 'merge.decided' then perform pg_sleep(0.5); end if; return new; end $$`);
    await pg.db.execute(sql`create trigger delay_merge_decided after insert on events for each row execute function delay_merge_decided()`);
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  test("an intent that holds the jobs row lock and a reactor fact that projects to jobs both finish", async () => {
    const c = started(await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Add a README", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, NO_LIMIT));
    const p = await loadJobProgress(pg.db, c.job, NO_LIMIT);
    const verdict = { outcome: "handover" as const, blockers: [], reasons: ["Autonomy is off."], waitingOn: [] };
    const fact = recordJobFact(pg.db, p, { kind: "merge_decided", headSha: "a".repeat(40), verdict, fingerprint: "0123456789abcdef" });
    await Bun.sleep(150);
    const intent = recordIntent(pg.db, OWNER, c.job, { kind: "steer", text: "Keep it short.", requestId: randomUUID() });
    const [decided, steered] = await Promise.all([fact, intent]);
    expect(steered).toMatchObject({ ok: true });
    expect(["recorded", "conflict"], "a deadlock victim reloads like a lost version race").toContain(decided);
    const types = (await readStream(pg.db, jobStream(c.job))).map((e) => e.type);
    expect(types.filter((t) => t === "control.requested")).toHaveLength(1);
    expect(types.filter((t) => t === "merge.decided")).toHaveLength(decided === "recorded" ? 1 : 0);
  });
});

describeDb("submitIntent with two principals on Postgres", () => {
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

  test("in a two-principal world a member's intent writes user:<member id>", async () => {
    const owner = principalOf({ id: "owner1", githubLogin: "octocat" }, "owner");
    const member = principalOf({ id: "member1", githubLogin: "hubot" }, "member");
    const c = started(await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Add a README", repo: RepoFullName.parse("acme/web"), claimedBy: owner.actor }, NO_LIMIT));
    const noTasks = () => Promise.reject(new Error("no Render in this test"));
    expect(await submitIntent(pg.db, noTasks, member, c.job, { kind: "steer", text: "Use tabs.", requestId: randomUUID() })).toMatchObject({ ok: true, kicked: false });
    expect(await submitIntent(pg.db, noTasks, owner, c.job, { kind: "stop", requestId: randomUUID(), reason: "owner" })).toMatchObject({ ok: true });
    const stream = await readStream(pg.db, jobStream(c.job));
    const controls = stream.filter((e) => e.type === "control.requested").map((e) => e.payload as { kind: string; by: string });
    expect(controls.map((p) => [p.kind, p.by])).toEqual([
      ["steer", "user:member1"],
      ["stop", "user:owner1"],
    ]);
    expect(stream.find((e) => e.type === "job.claimed")?.source, "the person who filed the job").toBe("user:owner1");
  });
});

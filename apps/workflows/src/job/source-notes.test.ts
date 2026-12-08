import { actorOf, githubActor, JOB_LIMITS, type JobId, RepoFullName, reportMoveId, SandboxId, SnapshotId, type TurnId } from "@factory/core";
import { appendTurnLines, claimJob, createDatabase, type Database, loadTurnProgress, moveStage, readStream, recordIntent, recordTurnFact, seedRepo, type TurnFact } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import type { ParsedLine } from "@factory/events";
import { prReader } from "@factory/github";
import { describeDb, FakeGitHub, freshDatabase, NO_LIMIT, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { advanceJob } from "./advance-job";
import { noJobCrash } from "./crash";
import type { JobDeps } from "./deps";
import { sourceLinks } from "../sources/links";

const repo = RepoFullName.parse("acme/web");
const OWNER = { actor: actorOf("owner"), role: "owner" } as const;
const ALICE = { actor: githubActor(101, "alice"), role: "member" } as const;
const sandboxId = SandboxId.parse("sbx-notes");

class Crashed extends Error {}

describeDb("notes on a job's GitHub issue", () => {
  let database: TestDatabase;
  let pg: Database;
  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 8);
    await seedRepo(pg.db, repo);
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  const github = new FakeGitHub();
  github.seedRepo(repo, { "README.md": "hi\n" });

  const deps = (): JobDeps => ({
    db: pg.db,
    runId: "trn-notes",
    tasks: { start: async (_task, _args, key) => ({ runId: `trn-${key}` }), status: async () => "running", cancel: async () => "canceled" },
    maxRunning: NO_LIMIT,
    keptSandboxMs: JOB_LIMITS.keptSandboxMs,
    llmSettleMs: 0,
    sandboxes: { terminate: async () => {} },
    deliverControl: async () => {},
    stopCommand: async () => {},
    followTurn: async () => {},
    publicUrl: async () => "https://factory.test",
    prReader: async () => prReader({ appId: github.appId, privateKey: github.privateKey }, github.fetch),
    links: sourceLinks(pg.db, { github: async () => prReader({ appId: github.appId, privateKey: github.privateKey }, github.fetch), linear: async () => null }),
    crash: noJobCrash,
    clock: () => new Date(),
    sleep: async () => {},
    log: () => {},
  });
  const run = (job: JobId, over: Partial<JobDeps> = {}) => advanceJob({ ...deps(), ...over }, { job });

  const started: TurnFact[] = [
    { kind: "sandbox_reserved", name: "fx-notes", recipeHash: null },
    { kind: "sandbox_attached", name: "fx-notes", sandboxId, snapshotId: SnapshotId.parse("snp-notes") },
    { kind: "workspace_prepared", path: "/workspace/notes", baseSha: "e".repeat(40), mode: "clone" },
    { kind: "turn_started", runId: "trn-turn", sandboxId, deadline: new Date(Date.now() + 3_600_000) },
  ];

  async function record(turn: TurnId, facts: TurnFact[]) {
    for (const fact of facts) expect(await recordTurnFact(pg.db, await loadTurnProgress(pg.db, turn), fact)).toBe("recorded");
  }

  /** A job filed from issue `number`, its first turn running. */
  async function filed(number: number) {
    github.seedIssue(repo, number);
    const claimed = await claimJob(pg.db, { source: "github", externalId: `${repo}#${number}`, task: "Fix the login bug", repo, claimedBy: ALICE.actor, harness: "claude", model: null }, NO_LIMIT);
    const turn = claimed.turn!;
    await record(turn, started);
    return { job: claimed.job, turn };
  }

  async function waiting(number: number) {
    const f = await filed(number);
    const report = { kind: "event", seq: 1, event: { type: "stage.reported", payload: { stage: "waiting", summary: "two fit", question: { text: "Which name, @alice?", options: ["max_items", "limit"] } } } } satisfies ParsedLine;
    await pg.db.transaction(async (tx) => {
      const [row] = await appendTurnLines(tx, { job: f.job, turn: f.turn }, [report]);
      await moveStage(tx, f.job, { stage: "waiting", at: row!.createdAt, eventId: reportMoveId(f.turn, 1) });
    });
    await record(f.turn, [{ kind: "turn_ended", outcome: "done", lastSeq: 1, costUsd: null }]);
    return f;
  }

  const notesOn = (number: number) => github.comments.filter((c) => c.number === number && c.type === "Bot").map((c) => c.body);
  const notesRecorded = async (job: string) => (await readStream(pg.db, `job:${job}`)).filter((e) => e.type === "effect.finished").length;

  test("the claim note is posted once across two reactor runs and links the job page", async () => {
    const f = await filed(501);
    await run(f.job);
    await run(f.job);
    expect(notesOn(501)).toEqual([expect.stringContaining(`is working on this issue. Follow the job at https://factory.test/jobs/${encodeURIComponent(f.job)}.`)]);
    expect(notesOn(501)[0]).toContain(`<!-- factory:note:${f.job}:claimed -->`);
    expect(await notesRecorded(f.job)).toBe(1);
  });

  test("a question is posted once with its numbered options, and its mention cannot notify", async () => {
    const w = await waiting(502);
    await run(w.job);
    await run(w.job);
    const [, question, ...rest] = notesOn(502);
    expect(rest).toEqual([]);
    expect(question).toContain("1. max_items\n2. limit");
    expect(question).toContain("Reply with an option number, or write your answer.");
    expect(question).toContain("@​alice");
  });

  test("a failed job gets one failure note saying why", async () => {
    const f = await filed(503);
    await record(f.turn, [{ kind: "turn_ended", outcome: "failed_agent", lastSeq: 0, costUsd: null }]);
    await run(f.job);
    await run(f.job);
    expect(notesOn(503)).toEqual([expect.stringContaining("is working on this issue"), expect.stringContaining("could not finish this issue because a turn failed: the agent failed.")]);
  });

  test("a job stopped from its issue gets no failure note", async () => {
    const f = await filed(504);
    expect(await recordIntent(pg.db, ALICE, f.job, { kind: "stop", requestId: randomUUID(), reason: "source" })).toMatchObject({ ok: true });
    await record(f.turn, [{ kind: "turn_ended", outcome: "cancelled", lastSeq: 0, costUsd: null }]);
    await run(f.job);
    expect(notesOn(504)).toEqual([expect.stringContaining("is working on this issue")]);
  });

  test("notes still go out while a person has taken the job over", async () => {
    const w = await waiting(505);
    expect(await recordIntent(pg.db, OWNER, w.job, { kind: "take_over", displaces: null, requestId: randomUUID() })).toMatchObject({ ok: true });
    await run(w.job);
    expect(notesOn(505)).toEqual([expect.stringContaining("is working on this issue"), expect.stringContaining("has a question")]);
  });

  test("a note written just before a crash is found past 100 older comments and edited, not posted again", async () => {
    const f = await filed(506);
    const old = new Date(Date.now() - 3_600_000);
    for (let i = 0; i < 120; i++) github.comments.push({ id: 90_000 + i, number: 506, body: `chatter ${i}`, type: "User", updatedAt: old });
    const crash = (point: string) => (point === "after-source-note" ? Promise.reject(new Crashed(point)) : undefined);
    await expect(run(f.job, { crash })).rejects.toBeInstanceOf(Crashed);
    expect(notesOn(506)).toHaveLength(1);
    await run(f.job);
    expect(notesOn(506), "the replay edited its note").toHaveLength(1);
    expect(await notesRecorded(f.job)).toBe(1);
  });
});

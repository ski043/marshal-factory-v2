import { AttemptNumber, awakeSeconds, boardCard, CommandId, SandboxId, SnapshotId, INBOX_FAILED_MAX_AGE_MS, inboxOf, QuestionId, RepoFullName, TurnId } from "@factory/core";
import { commandEnded, commandRequested, type ParsedLine, prDispatched, prFailed, turnRequested } from "@factory/events";
import { describeDb, freshDatabase, type TestDatabase, NO_LIMIT, started } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { BOARD_LIMIT, listBoard, loadBoardRow } from "./board";
import { loadJobProgress } from "./job-progress";
import { claimJob } from "./jobs";
import { migrate } from "./migrate";
import { createDatabase, type Database } from "./pool";
import { seedRepo } from "./repos";
import { jobs, merges, turns } from "./schema";
import { streamHead } from "./read";
import { insertEvents, type NewEvent } from "./store";
import { attemptStream } from "./streams";
import { appendTurnLines } from "./turn-log";
import { loadTurnProgress, recordTurnFact, type TurnFact } from "./turns";

describeDb("the board read", () => {
  let database: TestDatabase;
  let pg: Database;

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 2);
    await seedRepo(pg.db, RepoFullName.parse("acme/web"));
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  const claim = (task: string) => claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task, repo: RepoFullName.parse("acme/web"), claimedBy: "test" }, NO_LIMIT).then(started);

  test("listBoard sums each turn's cost, or a live turn's share of its session cost, one row per job", async () => {
    const a = await claim("Sort the list");
    const b = await claim("Fix the header");
    await pg.db.update(turns).set({ state: "done", outcome: "done", costUsd: 0.1, sessionCostUsd: 0.5 }).where(eq(turns.id, a.turn));
    const second = TurnId.parse(`turn_${"c".repeat(24)}`);
    await pg.db.insert(turns).values({ id: second, job: a.job, attempt: 1, n: 2, kind: "steer", prompt: "and by date", state: "running", sessionCostUsd: 0.3, requestedAt: new Date() });

    const board = await listBoard(pg.db);
    expect(board.map((row) => row.id).sort()).toEqual([a.job, b.job].sort());
    const rowA = board.find((row) => row.id === a.job)!;
    expect(rowA.spend.model.usd).toBeCloseTo(0.4, 10);
    expect(rowA.turn, "the latest turn of the current attempt").toMatchObject({ kind: "steer", state: "running", outcome: null });
    expect(board.find((row) => row.id === b.job), "a turn with no cost yet sums to null").toMatchObject({ spend: { model: { usd: null, tokens: null, unpricedTokens: null, unmeteredTurns: 0 }, awake: [] }, stage: "queued", pr: null, turn: { kind: "start", state: "pending" } });
  });

  test("listBoard shows the tokens of a turn with no price, counts a silent one as not metered, and estimates the sandbox's awake time from its facts", async () => {
    const run = async (job: Awaited<ReturnType<typeof claim>>, lines: readonly ParsedLine[]) => {
      const facts: TurnFact[] = [
        { kind: "sandbox_attached", name: `fx-${job.turn.slice(-6)}`, sandboxId: SandboxId.parse("sbx-board1"), snapshotId: SnapshotId.parse("snp-board1"), credential: "proxy" },
        { kind: "turn_started", runId: "trn-board", sandboxId: SandboxId.parse("sbx-board1"), deadline: new Date(Date.now() + 3_600_000), credential: "proxy" },
      ];
      for (const fact of facts) await recordTurnFact(pg.db, await loadTurnProgress(pg.db, job.turn), fact);
      await pg.db.transaction((tx) => appendTurnLines(tx, { job: job.job, turn: job.turn }, lines));
      await recordTurnFact(pg.db, await loadTurnProgress(pg.db, job.turn), { kind: "turn_ended", outcome: "done", lastSeq: lines.length, costUsd: null });
    };
    const finished = (input: number, output: number): ParsedLine => ({ kind: "event", seq: 1, event: { type: "driver.finished", payload: { stop: "end_turn", stopped_by: null, tokens: { input, output, cache_read: 0, cache_write: 0 }, error: null } } });
    const tokened = await claim("Count the tokens");
    const silent = await claim("Say nothing");
    await run(tokened, [finished(1200, 40)]);
    await run(silent, [finished(0, 0)]);

    const board = await listBoard(pg.db);
    const spendOf = (job: string) => board.find((row) => row.id === job)!.spend;
    const tokens = { input: 1200, output: 40, cacheRead: 0, cacheWrite: 0 };
    expect(spendOf(tokened.job).model).toEqual({ usd: null, tokens, unpricedTokens: tokens, unmeteredTurns: 0 });
    expect(spendOf(silent.job).model).toEqual({ usd: null, tokens: null, unpricedTokens: null, unmeteredTurns: 1 });
    const awake = spendOf(tokened.job).awake;
    const seconds = awakeSeconds(awake, Date.now() + 3_600_000);
    expect(seconds, "attach to turn end, plus the 15 minute idle tail").toBeGreaterThanOrEqual(900);
    expect(seconds).toBeLessThan(960);
    expect(awakeSeconds(awake, Date.now()), "the tail stops at now").toBeLessThan(60);
    expect((await listBoard(pg.db, undefined, new Date(Date.now() + 5_000))).find((row) => row.id === tokened.job)!.spend, "a later read with no new fact carries the same spend").toEqual(spendOf(tokened.job));
  });

  test("a clock row that fails its schema is skipped, and the board and the job's row still read", async () => {
    const job = await claim("Break the clock");
    const stream = attemptStream(job.job, AttemptNumber.parse(1));
    await pg.db.execute(sql`insert into events (stream, stream_version, job, type, version, source, payload) values (${stream}, ${(await streamHead(pg.db, stream)) + 1}, ${job.job}, 'command.started', 1, 'test', ${JSON.stringify({ id: 42 })}::jsonb)`);
    expect((await listBoard(pg.db)).find((row) => row.id === job.job)?.spend.awake).toEqual([]);
    expect((await loadBoardRow(pg.db, job.job))?.spend.awake).toEqual([]);
  });

  test("listBoard carries the latest turn's PR failure until a later openPr run of that turn is dispatched", async () => {
    const a = await claim("Install first");
    const stream = attemptStream(a.job, AttemptNumber.parse(1));
    const record = (facts: NewEvent[]) => pg.db.transaction(async (tx) => insertEvents(tx, stream, facts, { expectedVersion: await streamHead(tx, stream) }));
    const prFailureOf = async () => (await listBoard(pg.db)).find((row) => row.id === a.job)?.prFailure;
    expect(await prFailureOf()).toBeNull();
    await record([{ type: prFailed, source: "workflows", payload: { turn_id: a.turn, reason: "not_installed", detail: "install the App" }, idempotencyKey: `f1:${a.turn}` }]);
    expect(await prFailureOf()).toBe("not_installed");
    await record([{ type: prDispatched, source: "factory", payload: { turn_id: a.turn, request_seq: null, run_id: "trn-2", generation: 2 }, idempotencyKey: `d2:${a.turn}` }]);
    expect(await prFailureOf()).toBeNull();
    await record([{ type: prFailed, source: "workflows", payload: { turn_id: a.turn, reason: "not_installed", detail: "install the App" }, idempotencyKey: `f2:${a.turn}` }]);
    expect(await prFailureOf()).toBe("not_installed");
    const second = TurnId.parse(`turn_${"d".repeat(24)}`);
    await pg.db.insert(turns).values({ id: second, job: a.job, attempt: 1, n: 2, kind: "answer", prompt: "go on", state: "pending", requestedAt: new Date() });
    expect(await prFailureOf(), "an earlier turn's failure").toBeNull();
  });

  test("a command stays unpushed on the board row after a later turn's open_failed, and is pushed by a settled empty diff", async () => {
    const a = await claim("Run the fixer");
    const stream = attemptStream(a.job, AttemptNumber.parse(1));
    const record = (facts: NewEvent[]) => pg.db.transaction(async (tx) => insertEvents(tx, stream, facts, { expectedVersion: await streamHead(tx, stream) }));
    const id = CommandId.parse(`cmd_${"e".repeat(24)}`);
    const requested = (turn: TurnId, n: number): NewEvent => ({ type: turnRequested, source: "factory", payload: { turn_id: turn, n, kind: "steer", prompt: "push it", model: null } });
    const failed = (turn: TurnId, reason: "open_failed" | "no_changes"): NewEvent => ({ type: prFailed, source: "workflows", payload: { turn_id: turn, reason, detail: reason } });
    const unpushed = async () => {
      const row = (await loadBoardRow(pg.db, a.job))!;
      return { row: row.commands.unpushed.length, acts: boardCard(row).acts.commandsUnpushed, progress: (await loadJobProgress(pg.db, a.job, NO_LIMIT)).commands.unpushed.length };
    };
    const T2 = TurnId.parse(`${a.turn}-2`);
    const T3 = TurnId.parse(`${a.turn}-3`);
    await record([
      { type: commandRequested, source: "web", payload: { id, text: "npm run fix", by: "user:owner", request_id: randomUUID() } },
      { type: commandEnded, source: "workflows", payload: { id, outcome: "ok", exit_code: 0, bytes: 0, truncated: false } },
      requested(T2, 2),
      failed(T2, "open_failed"),
    ]);
    expect(await unpushed(), "a retriable failure pushed nothing").toEqual({ row: 1, acts: 1, progress: 1 });
    await record([requested(T3, 3), failed(T3, "no_changes")]);
    expect(await unpushed(), "the tree had nothing left to push").toEqual({ row: 0, acts: 0, progress: 0 });
  });
});

describeDb("the board read past its limit", () => {
  let database: TestDatabase;
  let pg: Database;

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 2);
    await seedRepo(pg.db, RepoFullName.parse("acme/web"));
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  const claim = (task: string) => claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task, repo: RepoFullName.parse("acme/web"), claimedBy: "test" }, NO_LIMIT).then(started);
  const now = new Date();
  const inboxJobs = async (limit?: number) => inboxOf((await listBoard(pg.db, limit, now)).map((row) => boardCard(row, now)), now).map((item) => item.card.id).sort();

  test("listBoard holds every older job with an inbox item, and leaves out a failed job past INBOX_FAILED_MAX_AGE_MS, so the inbox and its badge match an unlimited read", async () => {
    const old = new Date("2020-01-01T00:00:00Z");
    const [failed, asked, review, idle, revert, quiet] = [await claim("Old failure"), await claim("Old question"), await claim("Old review"), await claim("Old interruption"), await claim("Old failed revert"), await claim("Old and quiet")];
    const [held, busy] = [await claim("Old hold, idle past DRIVER_IDLE_MS"), await claim("Old hold, its driver just acted")];
    const [lastWeek, atTheAge] = [await claim("Failed six days ago"), await claim("Failed exactly INBOX_FAILED_MAX_AGE_MS ago")];
    for (let i = 0; i < BOARD_LIMIT; i++) await claim(`Recent ${i}`);
    const set = (job: string, values: Partial<typeof jobs.$inferInsert>) => pg.db.update(jobs).set({ stageAt: old, ...values }).where(eq(jobs.id, job));
    await set(failed.job, { stage: "failed", stageEventId: "turn_failed:old" });
    await set(lastWeek.job, { stage: "failed", stageEventId: "turn_failed:last-week", stageAt: new Date(now.getTime() - 6 * 24 * 3_600_000) });
    await set(atTheAge.job, { stage: "failed", stageEventId: "turn_failed:at-the-age", stageAt: new Date(now.getTime() - INBOX_FAILED_MAX_AGE_MS) });
    await set(asked.job, { stage: "waiting", question: { id: QuestionId.parse(`q:${asked.turn}:1`), source: "agent", text: "Which file?", options: [], turn: asked.turn, asked_at: old.toISOString() } });
    await set(review.job, { stage: "pr", prState: "open", checks: { kind: "read", value: { kind: "success", names: ["test"] } }, decision: { headSha: "a".repeat(40), outcome: "would_merge", blockers: [], reasons: [] } });
    await set(idle.job, { stage: "implementing" });
    await pg.db.update(turns).set({ state: "done", outcome: "interrupted" }).where(eq(turns.id, idle.turn));
    await set(revert.job, { stage: "merged" });
    await pg.db.insert(merges).values({ job: revert.job, attempt: 1, number: 7, sha: "b".repeat(40), via: "factory", at: old, watchState: "revert_failed", watchDetail: "conflict" });
    await set(quiet.job, { stage: "merged" });
    await set(held.job, { stage: "implementing", driver: "user:alice", driverSince: old, driverActiveAt: old });
    await set(busy.job, { stage: "implementing", driver: "user:alice", driverSince: old, driverActiveAt: new Date() });

    const expected = [asked, review, idle, revert, held, lastWeek, atTheAge].map((c) => c.job).sort();
    expect(await inboxJobs(10_000), "every item, read without a limit").toEqual(expected);
    expect(await inboxJobs(), "the same items under the board limit").toEqual(expected);
    const board = await listBoard(pg.db, BOARD_LIMIT, now);
    expect(board.length, "the newest rows plus the older rows with an item").toBe(BOARD_LIMIT + expected.length);
    expect(board.some((row) => row.id === failed.job), "an old failed job with nothing else for a person stays off").toBe(false);
    expect(board.some((row) => row.id === quiet.job), "an old job with nothing for a person stays off").toBe(false);
    expect(board.some((row) => row.id === busy.job), "a hold whose driver is active is not an item").toBe(false);
  }, 60_000);
});

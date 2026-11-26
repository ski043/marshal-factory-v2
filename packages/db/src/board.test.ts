import { AttemptNumber, RepoFullName, TurnId } from "@factory/core";
import { prDispatched, prFailed } from "@factory/events";
import { describeDb, freshDatabase, type TestDatabase, NO_LIMIT, started } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { listBoard } from "./board";
import { claimJob } from "./jobs";
import { migrate } from "./migrate";
import { createDatabase, type Database } from "./pool";
import { turns } from "./schema";
import { streamHead } from "./read";
import { insertEvents, type NewEvent } from "./store";
import { attemptStream } from "./streams";

describeDb("the board read", () => {
  let database: TestDatabase;
  let pg: Database;

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 2);
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  const claim = (task: string) => claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task, repo: RepoFullName.parse("acme/web"), claimedBy: "test" }, NO_LIMIT).then(started);

  test("listBoard sums coalesce(cost_usd, session_cost_usd), one row per job", async () => {
    const a = await claim("Sort the list");
    const b = await claim("Fix the header");
    await pg.db.update(turns).set({ state: "done", outcome: "done", costUsd: 0.1, sessionCostUsd: 0.5 }).where(eq(turns.id, a.turn));
    const second = TurnId.parse(`turn_${"c".repeat(24)}`);
    await pg.db.insert(turns).values({ id: second, job: a.job, attempt: 1, n: 2, kind: "steer", prompt: "and by date", state: "running", sessionCostUsd: 0.3, requestedAt: new Date() });

    const board = await listBoard(pg.db);
    expect(board.map((row) => row.id).sort()).toEqual([a.job, b.job].sort());
    const rowA = board.find((row) => row.id === a.job)!;
    expect(rowA.costUsd).toBeCloseTo(0.4, 10);
    expect(rowA.turn, "the latest turn of the current attempt").toMatchObject({ kind: "steer", state: "running", outcome: null });
    expect(board.find((row) => row.id === b.job), "a turn with no cost yet sums to null").toMatchObject({ costUsd: null, stage: "queued", pr: null, turn: { kind: "start", state: "pending" } });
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
});

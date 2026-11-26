import { RepoFullName, TurnId } from "@factory/core";
import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { listBoard } from "./board";
import { claimJob } from "./jobs";
import { migrate } from "./migrate";
import { createDatabase, type Database } from "./pool";
import { turns } from "./schema";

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

  const claim = (task: string) => claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task, repo: RepoFullName.parse("acme/web"), claimedBy: "test" });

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
});

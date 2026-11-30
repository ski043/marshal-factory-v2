import { boardCard, JOB_LIMITS, inboxItemOf, RepoFullName } from "@factory/core";
import { createDatabase, type Database, loadBoardRow, readStream, jobStream } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { describeDb, freshDatabase, NO_LIMIT, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { advanceJob } from "../job/advance-job";
import { noJobCrash } from "../job/crash";
import { FIXTURE_DETAIL, smokeInbox } from "./smoke-inbox";

describeDb("smokeInbox", () => {
  let database: TestDatabase;
  let pg: Database;
  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 4);
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  test("the fixture is one revert_failed inbox item that the reactor leaves alone", async () => {
    const { job } = await smokeInbox(pg.db, { repo: RepoFullName.parse("acme/web"), number: 999_999 });
    const card = boardCard((await loadBoardRow(pg.db, job))!);
    expect(card.attention).toEqual({ kind: "revert_failed", reason: FIXTURE_DETAIL, retried: false });
    expect(inboxItemOf(card)?.kind).toBe("revert_failed");

    const before = await readStream(pg.db, jobStream(job));
    const fail = () => Promise.reject(new Error("the fixture must not reach Render or GitHub"));
    const result = await advanceJob(
      {
        db: pg.db,
        runId: "trn-fixture",
        autonomy: "auto",
        tasks: { start: fail, status: fail, cancel: fail },
        maxRunning: NO_LIMIT,
        spendCapUsd: 60,
        keptSandboxMs: JOB_LIMITS.keptSandboxMs,
        llmSettleMs: 0,
        sandboxes: { terminate: fail },
        deliverControl: fail,
        followTurn: fail,
        prReader: fail,
        crash: noJobCrash,
        clock: () => new Date(),
        sleep: async () => {},
        log: () => {},
      },
      { job },
    );
    expect(result).toMatchObject({ waiting: "settled" });
    expect(await readStream(pg.db, jobStream(job)), "the reactor wrote nothing").toEqual(before);
  });
});

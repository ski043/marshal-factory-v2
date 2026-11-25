import { RETRY } from "@factory/core";
import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { migrate } from "./migrate";
import { createDatabase, type Database } from "./pool";
import { beginTaskAttempt } from "./task-attempts";

describeDb("task attempts on Postgres", () => {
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

  test.each(["runTurn", "openPr"] as const)("only the attempt after the %s retry policy's last retry is the last, per run", async (task) => {
    const lasts: boolean[] = [];
    for (let n = 0; n <= RETRY[task].maxRetries; n++) lasts.push((await beginTaskAttempt(pg.db, task, `trn-${task}`)).last);
    expect(lasts).toEqual([...Array<boolean>(RETRY[task].maxRetries).fill(false), true]);
    expect((await beginTaskAttempt(pg.db, task, `trn-${task}-other`)).last, "another run counts from 1").toBe(false);
  });

  test("a run with no Render id runs in-process, where nothing retries it", async () => {
    expect(await beginTaskAttempt(pg.db, "runTurn", undefined)).toEqual({ runId: "local", last: true });
  });
});

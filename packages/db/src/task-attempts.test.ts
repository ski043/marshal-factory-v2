import { RETRY, TASK_ATTEMPT_RETENTION_MS } from "@factory/core";
import { sql } from "drizzle-orm";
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

  test("a run's attempt count is pruned once the run can no longer be retried, and kept while it can", async () => {
    const at = (ms: number) => sql`now() - make_interval(secs => ${ms / 1_000})`;
    await pg.db.execute(sql`insert into task_attempts (run_id, attempts, started_at, last_at) values
      ('trn-expired', 7, ${at(TASK_ATTEMPT_RETENTION_MS + 60_000)}, ${at(TASK_ATTEMPT_RETENTION_MS + 60_000)}),
      ('trn-live', ${RETRY.runTurn.maxRetries}, ${at(TASK_ATTEMPT_RETENTION_MS - 60_000)}, now())`);
    await beginTaskAttempt(pg.db, "openPr", "trn-prune-trigger");
    const { rows } = await pg.db.execute<{ run_id: string }>(sql`select run_id from task_attempts where run_id in ('trn-expired', 'trn-live')`);
    expect(rows.map((row) => row.run_id)).toEqual(["trn-live"]);
    expect((await beginTaskAttempt(pg.db, "runTurn", "trn-live")).last, "the live run's count survived").toBe(true);
  });

  test("a run with no Render id runs in-process, where nothing retries it", async () => {
    expect(await beginTaskAttempt(pg.db, "runTurn", undefined)).toEqual({ runId: "local", last: true });
  });
});

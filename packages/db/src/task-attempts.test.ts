import { RETRY, TASK_ATTEMPT_RETENTION_MS } from "@factory/core";
import { sql } from "drizzle-orm";
import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, setSystemTime, spyOn, test } from "bun:test";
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
    setSystemTime();
    await pg?.end();
    await database?.drop();
  });

  const at = (ms: number) => sql`now() - make_interval(secs => ${ms / 1_000})`;
  const expired = at(TASK_ATTEMPT_RETENTION_MS + 60_000);
  const tenMinutes = 10 * 60_000;
  let clock = Date.now() + tenMinutes;
  const advanceClock = (ms: number) => setSystemTime((clock += ms));

  test.each(["runTurn", "openPr"] as const)("only the attempt after the %s retry policy's last retry is the last, per run", async (task) => {
    const lasts: boolean[] = [];
    for (let n = 0; n <= RETRY[task].maxRetries; n++) lasts.push((await beginTaskAttempt(pg.db, task, `trn-${task}`)).last);
    expect(lasts).toEqual([...Array<boolean>(RETRY[task].maxRetries).fill(false), true]);
    expect((await beginTaskAttempt(pg.db, task, `trn-${task}-other`)).last, "another run counts from 1").toBe(false);
  });

  test("a run's attempt count is pruned once the run can no longer be retried, and kept while it can", async () => {
    await pg.db.execute(sql`insert into task_attempts (run_id, attempts, started_at, last_at) values
      ('trn-expired', 7, ${expired}, ${expired}),
      ('trn-live', ${RETRY.runTurn.maxRetries}, ${at(TASK_ATTEMPT_RETENTION_MS - 60_000)}, now())`);
    advanceClock(tenMinutes);
    await beginTaskAttempt(pg.db, "openPr", "trn-prune-trigger");
    const { rows } = await pg.db.execute<{ run_id: string }>(sql`select run_id from task_attempts where run_id in ('trn-expired', 'trn-live')`);
    expect(rows.map((row) => row.run_id)).toEqual(["trn-live"]);
    expect((await beginTaskAttempt(pg.db, "runTurn", "trn-live")).last, "the live run's count survived").toBe(true);
  });

  test("a row with an old started_at and a fresh last_at survives a prune, and its next attempt counts n + 1", async () => {
    const n = RETRY.runTurn.maxRetries;
    await pg.db.execute(sql`insert into task_attempts (run_id, attempts, started_at, last_at) values ('trn-queued-long', ${n}, ${expired}, now())`);
    advanceClock(tenMinutes);
    await beginTaskAttempt(pg.db, "openPr", "trn-prune-trigger-2");
    expect((await beginTaskAttempt(pg.db, "runTurn", "trn-queued-long")).last, `attempt ${n + 1} is the last`).toBe(true);
    const { rows } = await pg.db.execute<{ attempts: number }>(sql`select attempts from task_attempts where run_id = 'trn-queued-long'`);
    expect(rows).toEqual([{ attempts: n + 1 }]);
  });

  test("the prune runs once inside a 10 minute window, and again in the next", async () => {
    const survives = async () => (await pg.db.execute(sql`select 1 from task_attempts where run_id = 'trn-throttle-expired'`)).rows.length === 1;
    const info = spyOn(console, "info").mockImplementation(() => {});
    try {
      advanceClock(tenMinutes);
      await beginTaskAttempt(pg.db, "openPr", "trn-throttle-1");
      await pg.db.execute(sql`insert into task_attempts (run_id, started_at, last_at) values ('trn-throttle-expired', ${expired}, ${expired})`);
      advanceClock(tenMinutes - 1_000);
      await beginTaskAttempt(pg.db, "openPr", "trn-throttle-2");
      await beginTaskAttempt(pg.db, "openPr", "trn-throttle-3");
      expect(await survives(), "no second prune inside the window").toBe(true);
      advanceClock(1_000);
      await beginTaskAttempt(pg.db, "openPr", "trn-throttle-4");
      expect(await survives(), "the next window prunes again").toBe(false);
      const lines = info.mock.calls.map(([line]) => String(line));
      expect(lines.filter((line) => line === "task_attempt.prune ran")).toHaveLength(2);
      expect(lines.filter((line) => /^task_attempt\.begin ms=\d+$/.test(line))).toHaveLength(4);
    } finally {
      info.mockRestore();
    }
  });

  test("a run with no Render id runs in-process, where nothing retries it", async () => {
    expect(await beginTaskAttempt(pg.db, "runTurn", undefined)).toEqual({ runId: "local", last: true });
  });
});

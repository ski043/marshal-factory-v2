// Adapted from render-examples/software-factory (MIT, © 2026 Render Services, Inc.), tests/db-postgres.test.ts@21ce196
import { AttemptNumber, JobId, jobId } from "@factory/core";
import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import journal from "../drizzle/meta/_journal.json";
import { attemptStarted, defineEvent, deliveryRecorded, jobClaimed } from "./catalog";
import { migrate } from "./migrate";
import { createDatabase, type Database, type Tx } from "./pool";
import { JOB_START, readJob, readStream } from "./read";
import { events } from "./schema";
import { append, MAX_PAYLOAD_BYTES, VersionConflict, type NewEvent } from "./store";
import { attemptStream, DeliveryId, deliveryStream, InvalidStream, jobStream } from "./streams";

const noted = defineEvent("test.noted", 1, z.strictObject({ text: z.string() }));
const delivery = (verdict: string, over: Partial<NewEvent> = {}): NewEvent => ({ type: deliveryRecorded, source: "test", payload: { event: "issues.labeled", verdict }, ...over });
const newDeliveryStream = () => deliveryStream("github", DeliveryId.parse(randomUUID()));
const newJob = () => jobId("linear", `FAC-${randomUUID().slice(0, 8)}`);

describeDb("event log on Postgres", () => {
  let database: TestDatabase;
  let pg: Database;

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 5);
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  /** Runs work in a transaction on its own connection and holds it open until commit(). */
  async function hold(work: (tx: Tx) => Promise<unknown>): Promise<{ commit(): Promise<void> }> {
    const { promise: released, resolve: release } = Promise.withResolvers<void>();
    const { promise: started, resolve: ready } = Promise.withResolvers<void>();
    const done = pg.db.transaction(async (tx) => {
      await work(tx);
      ready();
      await released;
    });
    await Promise.race([started, done]);
    return {
      async commit() {
        release();
        await done;
      },
    };
  }

  async function untilATransactionWaitsOnALock(): Promise<void> {
    for (let attempt = 0; attempt < 250; attempt++) {
      const { rows } = await pg.pool.query<{ waiting: number }>(
        "select count(*)::int as waiting from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
      );
      if (rows[0]?.waiting) return;
      await Bun.sleep(20);
    }
    throw new Error("no transaction is waiting on a lock");
  }

  test.each([
    ["the next version", undefined],
    ["an expected version", 0],
  ])("lets exactly one of two appends racing for %s commit, without a gap in the stream", async (_, expectedVersion) => {
    const stream = newDeliveryStream();
    const first = await hold((tx) => append(tx, stream, [delivery("first")], { expectedVersion }));
    const second = pg.db.transaction((tx) => append(tx, stream, [delivery("second")], { expectedVersion }));
    await untilATransactionWaitsOnALock();
    expect(await readStream(pg.db, stream), "nothing is visible while the first holds its transaction").toEqual([]);

    await first.commit();
    await expect(second, "the second append loses the race").rejects.toBeInstanceOf(VersionConflict);
    await pg.db.transaction((tx) => append(tx, stream, [delivery("retried")]));
    expect((await readStream(pg.db, stream)).map((event) => [event.streamVersion, event.payload])).toEqual([
      [1, { event: "issues.labeled", verdict: "first" }],
      [2, { event: "issues.labeled", verdict: "retried" }],
    ]);
  });

  test("an expected version someone already wrote past is a VersionConflict", async () => {
    const stream = newDeliveryStream();
    await pg.db.transaction((tx) => append(tx, stream, [delivery("a"), delivery("b")]));
    await expect(pg.db.transaction((tx) => append(tx, stream, [delivery("c")], { expectedVersion: 1 }))).rejects.toBeInstanceOf(VersionConflict);
    expect((await pg.db.transaction((tx) => append(tx, stream, [delivery("c")], { expectedVersion: 2 }))).map((e) => e.streamVersion)).toEqual([3]);
  });

  test("a repeated idempotency key inserts nothing and returns the original event", async () => {
    const stream = newDeliveryStream();
    const once = delivery("labeled", { idempotencyKey: `delivery:${randomUUID()}` });
    const [original] = await pg.db.transaction((tx) => append(tx, stream, [once], { expectedVersion: 0 }));
    const again = await pg.db.transaction((tx) => append(tx, stream, [{ ...once, payload: { event: "issues.labeled", verdict: "different" } }]));
    const retried = await pg.db.transaction((tx) => append(tx, stream, [once], { expectedVersion: 0 }));

    expect(again, "a plain repeat returns the original").toEqual([original!]);
    expect(retried, "a retry with its old expected version returns the original instead of a conflict").toEqual([original!]);
    expect(await readStream(pg.db, stream), "the stream holds one event").toEqual([original!]);
  });

  test("an idempotency key that names another stream's event is refused", async () => {
    const key = `delivery:${randomUUID()}`;
    await pg.db.transaction((tx) => append(tx, newDeliveryStream(), [delivery("a", { idempotencyKey: key })]));
    await expect(pg.db.transaction((tx) => append(tx, newDeliveryStream(), [delivery("b", { idempotencyKey: key })]))).rejects.toThrow(/already names a delivery.recorded event/);
  });

  test("a rolled-back transaction leaves no event", async () => {
    const stream = newDeliveryStream();
    const failed = pg.db.transaction(async (tx) => {
      await append(tx, stream, [delivery("doomed")]);
      throw new Error("the caller failed after appending");
    });
    await expect(failed).rejects.toThrow("the caller failed after appending");
    expect(await readStream(pg.db, stream)).toEqual([]);
  });

  test.each(["", "job:", "job:jira:FAC-1", "attempt:linear:FAC-1", "attempt:linear:FAC-1#0", "turn:", "turn:has space", "delivery:github", "delivery:email:abc", "run:abc"])(
    "refuses the malformed stream key %p",
    async (stream) => {
      await expect(pg.db.transaction((tx) => append(tx, stream, [delivery("x")]))).rejects.toBeInstanceOf(InvalidStream);
    },
  );

  test("refuses a payload its schema rejects, or one over the size cap, and writes nothing", async () => {
    const stream = newDeliveryStream();
    const invalid = { type: deliveryRecorded, source: "test", payload: { event: "issues.labeled" } } as unknown as NewEvent;
    const extra = { type: deliveryRecorded, source: "test", payload: { event: "x", verdict: "y", surprise: true } } as unknown as NewEvent;
    await expect(pg.db.transaction((tx) => append(tx, stream, [invalid]))).rejects.toThrow(/verdict/);
    await expect(pg.db.transaction((tx) => append(tx, stream, [extra]))).rejects.toThrow(/surprise/);
    await expect(pg.db.transaction((tx) => append(tx, stream, [{ type: noted, source: "test", payload: { text: "x".repeat(MAX_PAYLOAD_BYTES) } }]))).rejects.toThrow(/larger than 256 KB/);
    expect(await readStream(pg.db, stream)).toEqual([]);
  });

  test("refuses an event that names another job than its stream does", async () => {
    const job = newJob();
    const other = newJob();
    const claim = { type: jobClaimed, source: "test", payload: { key: "FAC-1", title: "t", repo: "acme/web" }, job: other };
    await expect(pg.db.transaction((tx) => append(tx, jobStream(job), [claim]))).rejects.toThrow(/names job/);
  });

  test("groups job, attempt and delivery events under their job", async () => {
    const job = newJob();
    const deliveryKey = newDeliveryStream();
    await pg.db.transaction(async (tx) => {
      await append(tx, deliveryKey, [delivery("claimed", { job })]);
      await append(tx, jobStream(job), [{ type: jobClaimed, source: "test", payload: { key: "FAC-1", title: "t", repo: "acme/web" } }]);
      await append(tx, attemptStream(job, AttemptNumber.parse(1)), [{ type: attemptStarted, source: "test", payload: {} }]);
    });
    const rows = await readJob(pg.db, job);
    expect(rows.map((event) => [event.stream, event.job])).toEqual([
      [deliveryKey, job],
      [jobStream(job), job],
      [attemptStream(job, AttemptNumber.parse(1)), job],
    ]);
    expect(JobId.safeParse(rows[0]?.job).success).toBe(true);
  });

  test("delivers a job's event whose transaction commits after a later one with a higher seq", async () => {
    const job = newJob();
    const late = await hold((tx) => append(tx, newDeliveryStream(), [delivery("late", { job })]));
    await pg.db.transaction((tx) => append(tx, newDeliveryStream(), [delivery("early", { job })]));

    expect(await readJob(pg.db, job, JOB_START), "nothing is read while an older transaction may still commit").toEqual([]);
    await late.commit();
    const read = await readJob(pg.db, job, JOB_START);
    expect(read.map((event) => (event.payload as { verdict: string }).verdict)).toEqual(["late", "early"]);
    expect(read[0]!.seq).toBeLessThan(read[1]!.seq);
    expect(await readJob(pg.db, job, read[1]!), "a reader resuming from its cursor sees nothing twice").toEqual([]);
  });

  test("applies each migration once when two processes start at once", async () => {
    const fresh = await freshDatabase();
    try {
      await Promise.all([migrate(fresh.url), migrate(fresh.url)]);
      const check = createDatabase(fresh.url, 1);
      try {
        const { rows } = await check.pool.query<{ n: number }>("select count(*)::int as n from drizzle.__drizzle_migrations");
        expect(rows[0]?.n).toBe(journal.entries.length);
        expect(await check.db.select().from(events)).toEqual([]);
      } finally {
        await check.end();
      }
    } finally {
      await fresh.drop();
    }
  });
});

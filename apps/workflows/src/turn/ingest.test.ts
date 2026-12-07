import { RepoFullName } from "@factory/core";
import { type Claimed, claimJob, createDatabase, type Database, type Db, jobKeyOf, readJob, readStream, schema, seedRepo, turnHead } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { type AgentEvent, encodeLine } from "@factory/events";
import { describeDb, freshDatabase, NO_LIMIT, started, type Started, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { type CrashHook, noCrash } from "./crash";
import { TurnIngester } from "./ingest";

const report = (stage: "implementing" | "verifying"): AgentEvent => ({ type: "stage.reported", payload: { stage, summary: stage } });
const message = (text: string): AgentEvent => ({ type: "agent.message", payload: { message_id: "m1", part: 0, role: "assistant", text } });
const raw = (seq: number, event: AgentEvent) => encodeLine(seq, new Date(), event);

describeDb("TurnIngester on Postgres", () => {
  let database: TestDatabase;
  let pg: Database;

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 4);
    await seedRepo(pg.db, RepoFullName.parse("acme/web"));
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  const claim = () => claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "t", repo: RepoFullName.parse("acme/web"), claimedBy: "test" }, NO_LIMIT).then(started);

  function ingester(c: Started<Claimed>, { after = 0, crash = noCrash, db = pg.db, batchLines = 50 }: { after?: number; crash?: CrashHook; db?: Db; batchLines?: number } = {}) {
    const aborts: number[] = [];
    const sink = new TurnIngester({
      db,
      ctx: { job: c.job, jobKey: jobKeyOf(c.job), attempt: c.attempt, turn: c.turn },
      after,
      crash,
      batchLines,
      batchMs: 10,
      abort: () => aborts.push(1),
    });
    return { sink, aborts };
  }

  test("the same lines ingested again from the start store no row and move no stage", async () => {
    const c = await claim();
    const lines = [raw(1, report("implementing")), raw(2, report("verifying"))];
    const first = ingester(c);
    for (const line of lines) first.sink.push(line);
    await first.sink.flush();
    const before = await readJob(pg.db, c.job);
    expect(before.filter((e) => e.type === "job.stage_changed").map((e) => (e.payload as { to: string }).to)).toEqual(["implementing", "verifying"]);

    const zombie = ingester(c);
    for (const line of lines) zombie.sink.push(line);
    await zombie.sink.flush();
    expect(zombie.sink.committed).toBe(2);
    expect(await readJob(pg.db, c.job)).toEqual(before);
  });

  test("a line naming a factory event is stored as line.rejected and moves nothing", async () => {
    const c = await claim();
    const forged = JSON.stringify({ v: 1, seq: 1, at: new Date().toISOString(), type: "job.stage_changed", p: { from: "queued", to: "merged", cause: "merged", move_id: "m", at: new Date().toISOString() } });
    const { sink } = ingester(c);
    sink.push(forged);
    await sink.flush();
    expect((await readStream(pg.db, `turn:${c.turn}`)).map((e) => [e.type, (e.payload as { type: string }).type])).toEqual([["line.rejected", "job.stage_changed"]]);
    expect((await readStream(pg.db, `job:${c.job}`)).map((e) => e.type)).toEqual(["job.claimed"]);
  });

  test("a batch whose transaction fails after the append leaves no row and the same head", async () => {
    const c = await claim();
    const { sink, aborts } = ingester(c, {
      crash: (point) => {
        if (point === "ingest-before-commit") throw new Error("killed before the commit");
      },
    });
    sink.push(raw(1, report("implementing")));
    await sink.flush();
    expect(sink.stop).toMatchObject({ kind: "failed" });
    expect(aborts.length).toBeGreaterThan(0);
    expect(await turnHead(pg.db, c.turn)).toBe(0);
    expect((await readStream(pg.db, `job:${c.job}`)).map((e) => e.type)).toEqual(["job.claimed"]);
  });

  test("a commit that fails after a protocol stop surfaces as a failed commit, so the run retries instead of ending short", async () => {
    const c = await claim();
    const { sink } = ingester(c, {
      crash: (point) => {
        if (point === "ingest-before-commit") throw new Error("database down");
      },
    });
    sink.push(raw(1, report("implementing")));
    sink.push("not json");
    await sink.flush();
    expect(sink.stop).toMatchObject({ kind: "failed" });
  });

  test("a skipped seq or a broken envelope stops the ingester as a protocol error, and lines before it commit", async () => {
    const c = await claim();
    const gap = ingester(c);
    gap.sink.push(raw(1, report("implementing")));
    gap.sink.push(raw(3, report("verifying")));
    await gap.sink.flush();
    expect(gap.sink.stop).toEqual({ kind: "protocol", error: "gap" });
    expect(await turnHead(pg.db, c.turn)).toBe(1);

    const other = await claim();
    const broken = ingester(other);
    broken.sink.push(raw(1, report("implementing")));
    broken.sink.push('{"v":1,"seq":2,"at":"2026-11-24T10:00:00.000Z","type":"agent.message"');
    await broken.sink.flush();
    expect(broken.sink.stop).toMatchObject({ kind: "protocol", error: { code: "bad_json" } });
    expect(broken.aborts.length).toBeGreaterThan(0);
    expect(await turnHead(pg.db, other.turn)).toBe(1);
  });

  test("a NUL or a lone surrogate in agent text is stored as U+FFFD, and the lines after it still commit", async () => {
    const c = await claim();
    const { sink } = ingester(c);
    sink.push(raw(1, message("a\u0000b")));
    sink.push(raw(2, message("half \ud83d")));
    sink.push(raw(3, report("implementing")));
    await sink.flush();
    expect(sink.stop).toBeNull();
    expect(await turnHead(pg.db, c.turn)).toBe(3);
    expect((await readStream(pg.db, `turn:${c.turn}`)).map((e) => (e.payload as { text?: string }).text ?? e.type)).toEqual(["a\ufffdb", "half \ufffd", "stage.reported"]);
  });

  test("a report committed by an ingester whose transaction started first still moves the stage past the one before it", async () => {
    const c = await claim();
    const { promise: opened, resolve: open } = Promise.withResolvers<void>();
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    const early = Object.create(pg.db) as Db;
    early.transaction = ((work: Parameters<Db["transaction"]>[0]) =>
      pg.db.transaction(async (tx) => {
        await tx.execute(sql`select now()`);
        open();
        await gate;
        return work(tx);
      })) as Db["transaction"];
    const slow = ingester(c, { db: early });
    slow.sink.push(raw(1, report("implementing")));
    slow.sink.push(raw(2, report("verifying")));
    const slowDone = slow.sink.flush();
    await opened;
    const fast = ingester(c);
    fast.sink.push(raw(1, report("implementing")));
    await fast.sink.flush();
    release();
    await slowDone;
    expect(slow.sink.stop).toBeNull();
    const [job] = await pg.db.select().from(schema.jobs).where(eq(schema.jobs.id, c.job));
    expect(job?.stage).toBe("verifying");
  });

  test("two live generations ingesting one turn at different heads at once both commit, with each line stored once", async () => {
    for (let trial = 0; trial < 20; trial++) {
      const c = await claim();
      const lines = Array.from({ length: 40 }, (_, i) => raw(i + 1, i % 10 === 0 ? report(i % 20 === 0 ? "implementing" : "verifying") : message(`line ${i + 1}`)));
      const behind = ingester(c, { after: 0, batchLines: 2 });
      const ahead = ingester(c, { after: 0, batchLines: 3 });
      for (const line of lines.slice(0, 5)) ahead.sink.push(line);
      await ahead.sink.flush();
      for (const line of lines) behind.sink.push(line);
      for (const line of lines.slice(5)) ahead.sink.push(line);
      await Promise.all([behind.sink.flush(), ahead.sink.flush()]);
      expect([behind.sink.stop, ahead.sink.stop], `trial ${trial}`).toEqual([null, null]);
      expect(await turnHead(pg.db, c.turn)).toBe(40);
      expect((await readStream(pg.db, `turn:${c.turn}`)).map((e) => e.streamVersion)).toEqual(lines.map((_, i) => i + 1));
    }
  });
});

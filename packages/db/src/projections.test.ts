import { AttemptNumber, decideStage, factoryEventId, type JobId, jobId, type StageMove } from "@factory/core";
import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import { attemptStarted, jobClaimed, jobStageChanged } from "./catalog";
import { migrate } from "./migrate";
import { createDatabase, type Database, type Tx } from "./pool";
import { ProjectionError, rebuild } from "./projections";
import { readStream } from "./read";
import { jobs } from "./schema";
import { append, VersionConflict } from "./store";
import { attemptStream, jobStream } from "./streams";

const source = "test";

describeDb("jobs projection", () => {
  let database: TestDatabase;
  let pg: Database;

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 3);
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  const newJob = () => jobId("linear", `FAC-${randomUUID().slice(0, 8)}`);
  const row = async (id: JobId) => (await pg.db.select().from(jobs).where(eq(jobs.id, id)))[0];

  const claim = (tx: Tx, id: JobId, key = "FAC-1") =>
    append(tx, jobStream(id), [{ type: jobClaimed, source, payload: { key, title: "Sort the list", repo: "acme/web" } }], { expectedVersion: 0 });

  const startAttempt = (tx: Tx, id: JobId, n: number) => append(tx, attemptStream(id, AttemptNumber.parse(n)), [{ type: attemptStarted, source, payload: {} }], { expectedVersion: 0 });

  /** What a workflow task does: read the job, let decideStage judge the move, append only what it applies. */
  async function moveStage(id: JobId, move: StageMove) {
    return pg.db.transaction(async (tx) => {
      const [current] = await tx.select().from(jobs).where(eq(jobs.id, id));
      if (!current) throw new Error(`no job ${id}`);
      const verdict = decideStage(current, move);
      if (verdict.outcome !== "apply") return verdict;
      const version = (await readStream(tx, jobStream(id))).length;
      await append(
        tx,
        jobStream(id),
        [{ type: jobStageChanged, source, payload: { from: current.stage, to: move.stage, cause: verdict.cause, move_id: move.eventId, at: move.at.toISOString() } }],
        { expectedVersion: version },
      );
      return verdict;
    });
  }

  test("a claim, an attempt and applied stage moves build the job's row", async () => {
    const id = newJob();
    const claimed = await pg.db.transaction(async (tx) => {
      const [event] = await claim(tx, id, "FAC-7");
      await startAttempt(tx, id, 1);
      return event!;
    });
    expect(await row(id), "a claimed job starts queued at its claim").toEqual({
      id,
      source: "linear",
      key: "FAC-7",
      title: "Sort the list",
      repo: "acme/web",
      stage: "queued",
      stageAt: claimed.createdAt,
      stageEventId: null,
      attempt: 1,
    });

    const at = new Date(claimed.createdAt.getTime() + 1_000);
    expect(await moveStage(id, { stage: "triage", at, eventId: "report-1", branch: "factory/FAC-7" })).toEqual({ outcome: "apply", cause: "report" });
    expect(await row(id)).toMatchObject({ stage: "triage", stageAt: at, stageEventId: "report-1" });
  });

  test("a move decideStage refuses or skips appends nothing and leaves the row", async () => {
    const id = newJob();
    await pg.db.transaction((tx) => claim(tx, id));
    const before = (await row(id))!;
    const later = new Date(before.stageAt.getTime() + 1_000);

    expect(await moveStage(id, { stage: "merged", at: later, eventId: "report-1" })).toMatchObject({ outcome: "refuse" });
    expect(await moveStage(id, { stage: "triage", at: new Date(0), eventId: "report-2" })).toMatchObject({ outcome: "skip", reason: "stale" });
    expect(await row(id)).toEqual(before);
    expect((await readStream(pg.db, jobStream(id))).map((e) => e.type)).toEqual(["job.claimed"]);
  });

  test("a factory cause applies through the same path", async () => {
    const id = newJob();
    await pg.db.transaction((tx) => claim(tx, id));
    const at = new Date(Date.now() + 1_000);
    expect(await moveStage(id, { stage: "failed", at, eventId: factoryEventId("watchdog", id, 1) })).toEqual({ outcome: "apply", cause: "watchdog" });
    expect(await row(id)).toMatchObject({ stage: "failed" });
  });

  test("a second claim of the same job loses on the stream version", async () => {
    const id = newJob();
    await pg.db.transaction((tx) => claim(tx, id));
    await expect(pg.db.transaction((tx) => claim(tx, id))).rejects.toBeInstanceOf(VersionConflict);
  });

  test("a failing projection leaves neither the event nor a row", async () => {
    const id = newJob();
    const orphan = pg.db.transaction((tx) =>
      append(tx, jobStream(id), [{ type: jobStageChanged, source, payload: { from: "queued", to: "triage", cause: "report", move_id: "r", at: new Date().toISOString() } }]),
    );
    await expect(orphan, "a stage change for a job never claimed").rejects.toBeInstanceOf(ProjectionError);
    await expect(pg.db.transaction((tx) => startAttempt(tx, id, 1)), "an attempt for a job never claimed").rejects.toBeInstanceOf(ProjectionError);
    expect(await readStream(pg.db, jobStream(id))).toEqual([]);
    expect(await readStream(pg.db, attemptStream(id, AttemptNumber.parse(1)))).toEqual([]);
    expect(await row(id)).toBeUndefined();
  });

  test("a rolled-back claim leaves neither the event nor a row", async () => {
    const id = newJob();
    const rolledBack = pg.db.transaction(async (tx) => {
      await claim(tx, id);
      throw new Error("the task crashed after claiming");
    });
    await expect(rolledBack).rejects.toThrow("the task crashed after claiming");
    expect(await readStream(pg.db, jobStream(id))).toEqual([]);
    expect(await row(id)).toBeUndefined();
  });

  test("rebuild from the log reproduces the projection exactly", async () => {
    for (const [n, attempts] of [[1, 1], [2, 2], [3, 0]] as const) {
      const id = newJob();
      await pg.db.transaction(async (tx) => {
        await claim(tx, id, `FAC-${n}`);
        for (let a = 1; a <= attempts; a++) await startAttempt(tx, id, a);
      });
      const at = new Date(Date.now() + n * 1_000);
      if (n !== 3) await moveStage(id, { stage: "triage", at, eventId: `report-${n}` });
      if (n === 2) await moveStage(id, { stage: "implementing", at: new Date(at.getTime() + 500), eventId: `report-${n}b`, branch: "factory/FAC-2-a2" });
    }
    const snapshot = await pg.db.select().from(jobs).orderBy(asc(jobs.id));
    const { rows: counted } = await pg.pool.query<{ n: number }>("select count(*)::int as n from events");

    await pg.db.update(jobs).set({ stage: "merged", title: "drifted" });
    await pg.db.insert(jobs).values({ id: "linear:STRAY-1", source: "linear", key: "STRAY-1", title: "no events", repo: "acme/web", stage: "queued", stageAt: new Date(), stageEventId: null, attempt: 0 });

    expect(await rebuild(pg.db), "every event is replayed").toBe(counted[0]!.n);
    expect(await pg.db.select().from(jobs).orderBy(asc(jobs.id))).toEqual(snapshot);
  });
});

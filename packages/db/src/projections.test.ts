import { AttemptNumber, factoryEventId, type JobId, jobId, reportMoveId, type StageMove, TurnId } from "@factory/core";
import { attemptStarted, jobClaimed, jobStageChanged, prFailed, prOpened } from "@factory/events";
import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import { migrate } from "./migrate";
import { createDatabase, type Database, type Tx } from "./pool";
import { ProjectionError, rebuild } from "./projections";
import { readStream } from "./read";
import { moveStage as moveJobStage } from "./stage";
import { jobs } from "./schema";
import { append, insertEvents, VersionConflict } from "./store";
import { appendTurnLines } from "./turn-log";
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

  const moveStage = (id: JobId, move: StageMove) => pg.db.transaction((tx) => moveJobStage(tx, id, move));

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
      task: null,
      prNumber: null,
      prUrl: null,
      prHead: null,
      question: null,
      stopRequestedAt: null,
      prState: null,
      checks: null,
      prHeadOwned: null,
      prMergeable: null,
      rounds: { ciFix: 0, conflict: 0, review: 0 },
      decision: null,
      merging: null,
    });

    const at = new Date(claimed.createdAt.getTime() + 1_000);
    expect(await moveStage(id, { stage: "triage", at, eventId: "report-1", branch: "factory/FAC-7" })).toEqual({ outcome: "apply", cause: "report" });
    expect(await row(id)).toMatchObject({ stage: "triage", stageAt: at, stageEventId: "report-1" });
  });

  test("a move decideStage refuses or skips leaves the row; only the refusal is recorded", async () => {
    const id = newJob();
    await pg.db.transaction((tx) => claim(tx, id));
    const before = (await row(id))!;
    const later = new Date(before.stageAt.getTime() + 1_000);

    expect(await moveStage(id, { stage: "merged", at: later, eventId: "report-1" })).toMatchObject({ outcome: "refuse" });
    expect(await moveStage(id, { stage: "triage", at: new Date(0), eventId: "report-2" })).toMatchObject({ outcome: "skip", reason: "stale" });
    expect(await row(id)).toEqual(before);
    expect((await readStream(pg.db, jobStream(id))).map((e) => e.type)).toEqual(["job.claimed", "job.stage_refused"]);
  });

  test("a factory cause applies through the same path", async () => {
    const id = newJob();
    await pg.db.transaction((tx) => claim(tx, id));
    const at = new Date(Date.now() + 1_000);
    expect(await moveStage(id, { stage: "failed", at, eventId: factoryEventId("turn_failed", id, 1) })).toEqual({ outcome: "apply", cause: "turn_failed" });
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
      insertEvents(tx, jobStream(id), [{ type: jobStageChanged, source, payload: { from: "queued", to: "triage", cause: "report", move_id: "r", at: new Date().toISOString() } }]),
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

  test("pr.opened sets pr_number, pr_url and pr_head, and db:rebuild reproduces them", async () => {
    const id = newJob();
    const head = "a".repeat(40);
    await pg.db.transaction(async (tx) => {
      await append(tx, jobStream(id), [{ type: jobClaimed, source, payload: { key: "FAC-9", title: "Sort the list", repo: "acme/web", task: "Sort the list\nby date" } }], { expectedVersion: 0 });
      await startAttempt(tx, id, 1);
      await insertEvents(tx, attemptStream(id, AttemptNumber.parse(1)), [
        { type: prOpened, source, payload: { turn_id: TurnId.parse(`turn_${"b".repeat(24)}`), number: 12, url: "https://github.com/acme/web/pull/12", head_sha: head } },
      ]);
    });
    const opened = { task: "Sort the list\nby date", prNumber: 12, prUrl: "https://github.com/acme/web/pull/12", prHead: head };
    expect(await row(id)).toMatchObject(opened);

    await pg.db.update(jobs).set({ task: null, prNumber: null, prUrl: null, prHead: null }).where(eq(jobs.id, id));
    await rebuild(pg.db);
    expect(await row(id)).toMatchObject(opened);
  });

  test("pr.failed sets the factory question, and a move out of waiting clears it", async () => {
    const id = newJob();
    const turn = TurnId.parse(`turn_${"c".repeat(24)}`);
    const fail = (reason: "no_changes" | "open_failed") => [{ type: prFailed, source, payload: { turn_id: turn, reason, detail: "the turn changed no files against abc" } }];
    await pg.db.transaction(async (tx) => {
      await claim(tx, id, "FAC-11");
      await startAttempt(tx, id, 1);
      await insertEvents(tx, attemptStream(id, AttemptNumber.parse(1)), fail("open_failed"));
    });
    expect((await row(id))?.question, "a failure Retry PR can fix asks nothing").toBeNull();

    await pg.db.transaction((tx) => insertEvents(tx, attemptStream(id, AttemptNumber.parse(1)), fail("no_changes")));
    await moveStage(id, { stage: "waiting", at: new Date(Date.now() + 1_000), eventId: factoryEventId("pr_result", "waiting", turn) });
    const asked = {
      id: `q:${turn}:pr`,
      source: "factory",
      text: "No PR: the turn changed no files (the turn changed no files against abc). The agent finished without editing any file. Tell it what to change.",
      options: [],
      turn,
    };
    expect(await row(id)).toMatchObject({ stage: "waiting", question: asked });

    await pg.db.update(jobs).set({ question: null }).where(eq(jobs.id, id));
    await rebuild(pg.db);
    expect((await row(id))?.question, "db:rebuild reproduces the question").toMatchObject(asked);

    await moveStage(id, { stage: "queued", at: new Date(Date.now() + 2_000), eventId: factoryEventId("resume", asked.id) });
    expect(await row(id)).toMatchObject({ stage: "queued", question: null });
  });

  test("a waiting report ingested in one batch with an earlier report keeps its question after both moves", async () => {
    const id = newJob();
    const turn = TurnId.parse(`turn_${"d".repeat(24)}`);
    await pg.db.transaction(async (tx) => {
      await claim(tx, id, "FAC-12");
      await startAttempt(tx, id, 1);
    });
    await pg.db.transaction(async (tx) => {
      const rows = await appendTurnLines(tx, { job: id, turn }, [
        { kind: "event", seq: 1, event: { type: "stage.reported", payload: { stage: "implementing", summary: "renaming" } } },
        { kind: "event", seq: 2, event: { type: "stage.reported", payload: { stage: "waiting", summary: "two fit", question: { text: "Which name?", options: ["a", "b"] } } } },
      ]);
      for (const row of rows) await moveJobStage(tx, id, { stage: row.event.type === "stage.reported" ? row.event.payload.stage : "triage", at: row.createdAt, eventId: reportMoveId(turn, row.seq) });
    });
    expect(await row(id)).toMatchObject({ stage: "waiting", question: { id: `q:${turn}:2`, source: "agent", text: "Which name?", options: ["a", "b"] } });
  });
});

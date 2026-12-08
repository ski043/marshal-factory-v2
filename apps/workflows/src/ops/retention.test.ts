import { AS_FACTORY, DEFAULT_SETTINGS, factoryEventId, JOB_LIMITS, type JobId, RepoFullName, retentionPolicy } from "@factory/core";
import { checkRebuild, claimJob, createDatabase, type Database, loadRetentionCursor, retentionCandidates, saveRetentionCursor, schema, seedRepo } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { moveStageNow } from "@factory/db/testing";
import { intake } from "@factory/sources";
import { pollTargets } from "@factory/sources/link";
import { describeDb, freshDatabase, NO_LIMIT, started, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import { advanceJob } from "../job/advance-job";
import { noJobCrash } from "../job/crash";
import type { JobDeps } from "../job/deps";
import { RETENTION_BATCH, retention, type RetentionDeps } from "./retention";

const DAY = 24 * 3_600_000;
const repo = RepoFullName.parse("acme/api");
const at = (days: number) => ({ at: new Date(Date.now() + days * DAY).toISOString() });

describeDb("the retention task", () => {
  let database: TestDatabase;
  let pg: Database;
  let deps: RetentionDeps;

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 4);
    await seedRepo(pg.db, repo);
    deps = { db: pg.db, policy: retentionPolicy({}), log: () => {} };
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  let issue = 1;
  const draftOf = (number: number) => ({ source: "github" as const, externalId: `${repo}#${number}`, task: "Fix the header", repo, claimedBy: "test" });

  async function failedJobs(n: number, stage: "failed" | "merged" = "failed"): Promise<JobId[]> {
    const ids: JobId[] = [];
    for (let i = 0; i < n; i++) {
      const c = started(await claimJob(pg.db, draftOf(issue++), NO_LIMIT));
      const eventId = stage === "failed" ? factoryEventId("stop", `${c.job}#1`) : factoryEventId("merged", `${c.job}#1`);
      await pg.db.transaction((tx) => moveStageNow(tx, c.job, { stage, eventId }));
      await pg.db.update(schema.jobWakes).set({ wakeAt: null }).where(eq(schema.jobWakes.job, c.job));
      ids.push(c.job);
    }
    return ids;
  }

  const stateOf = async (ids: JobId[]) => ({
    jobs: await pg.db.select({ id: schema.jobs.id, archivedAt: schema.jobs.archivedAt }).from(schema.jobs).where(inArray(schema.jobs.id, ids)).orderBy(schema.jobs.id),
    pruned: (await pg.db.select({ id: schema.prunedJobs.id }).from(schema.prunedJobs).where(inArray(schema.prunedJobs.id, ids))).length,
    events: Number((await pg.db.execute<{ n: number }>(sql`select count(*) as n from events`)).rows[0]!.n),
  });

  const drain = async (days: number) => {
    for (;;) {
      const fromOldest = (await loadRetentionCursor(pg.db)) === null;
      const run = await retention(deps, at(days));
      if (fromOldest && !run.jobs.archived && !run.jobs.pruned && (await loadRetentionCursor(pg.db)) === null) return;
    }
  };

  const expectReplayMatches = async () => expect((await checkRebuild(pg.db)).tables.flatMap((t) => Object.keys(t.differing))).toEqual([]);

  test("a second run with the same input changes nothing, after an archive and after a prune", async () => {
    const ids = await failedJobs(3);
    expect((await retention(deps, at(8))).jobs).toMatchObject({ archived: 3 });
    const archived = await stateOf(ids);
    expect(archived.jobs.every((j) => j.archivedAt !== null)).toBe(true);
    expect((await retention(deps, at(8))).jobs, "nothing is left to archive").toEqual({});
    expect(await stateOf(ids)).toEqual(archived);
    await expectReplayMatches();

    expect((await retention(deps, at(100))).jobs).toMatchObject({ pruned: 3 });
    const pruned = await stateOf(ids);
    expect(pruned).toMatchObject({ jobs: [], pruned: 3 });
    expect((await retention(deps, at(100))).jobs, "nothing is left to prune").toEqual({});
    expect(await stateOf(ids)).toEqual(pruned);
    await expectReplayMatches();
  });

  test("one run acts on at most the batch, and the next run takes the rest", async () => {
    const ids = await failedJobs(RETENTION_BATCH.acted + 2);
    const first = await retention(deps, at(8));
    expect(first.jobs.archived).toBe(RETENTION_BATCH.acted);
    expect((await stateOf(ids)).jobs.filter((j) => j.archivedAt === null)).toHaveLength(2);
    expect((await retention(deps, at(8))).jobs).toEqual({ archived: 2 });
  }, 30_000);

  test("jobs kept for a person never hold back a newer job behind them", async () => {
    await drain(8);
    const waiting = await failedJobs(RETENTION_BATCH.acted + 1);
    const [merged] = await failedJobs(1, "merged");
    const oneDay = { ...deps, policy: { ...deps.policy, archiveAfterMs: DAY } };
    const run = await retention(oneDay, at(2));
    expect(run.jobs, "every failed job is still in the inbox, so it is kept, and the merged one behind them is archived").toEqual({ kept: waiting.length, archived: 1 });
    expect((await stateOf([merged!])).jobs[0]?.archivedAt).toBeInstanceOf(Date);
  }, 30_000);

  test("after a prune, a re-poll of the still-labeled issue claims nothing, and a kick for the job is a no-op", async () => {
    const number = issue;
    const [job] = await failedJobs(1);
    await drain(8);
    await drain(100);

    expect((await pollTargets(pg.db, "github")).known.has(job!), "the poll treats the pruned issue as known").toBe(true);
    const intakeDeps = { db: pg.db, tasks: async () => ({ start: async () => ({ runId: "trn-x" }), status: async () => "succeeded" as const, cancel: async () => "canceled" as const }), settings: { ...DEFAULT_SETTINGS, maxRunning: NO_LIMIT } };
    expect(await intake(intakeDeps, { source: "github", externalId: `${repo}#${number}`, task: "Fix the header", repo, by: AS_FACTORY.actor })).toEqual({ kind: "refused", reason: "job_pruned" });
    expect(await pg.db.select().from(schema.jobs).where(eq(schema.jobs.id, job!))).toEqual([]);

    const jobDeps: JobDeps = {
      db: pg.db,
      runId: "trn-advance-1",
      tasks: { start: async () => ({ runId: "trn-x" }), status: async () => "succeeded", cancel: async () => "canceled" },
      maxRunning: NO_LIMIT,
      keptSandboxMs: JOB_LIMITS.keptSandboxMs,
      llmSettleMs: 0,
      sandboxes: { terminate: async () => {} },
      deliverControl: async () => {},
      stopCommand: async () => {},
      followTurn: async () => {},
      publicUrl: async () => null,
      prReader: async () => null,
      crash: noJobCrash,
      clock: () => new Date(),
      sleep: async () => {},
      log: () => {},
    };
    await pg.db.insert(schema.jobWakes).values({ job: job!, wakeAt: new Date(), version: 1 });
    expect(await advanceJob(jobDeps, { job: job! })).toEqual({ job: job!, pruned: true });
    expect(await pg.db.select().from(schema.jobWakes).where(eq(schema.jobWakes.job, job!)), "the wake a racing hint left is gone, so reconcile stops kicking").toEqual([]);
  });

  test("more kept jobs than one run examines never stall it: the next run goes on from where the last one stopped", async () => {
    await drain(8);
    await saveRetentionCursor(pg.db, null);
    const oneDay = { ...deps, policy: { ...deps.policy, archiveAfterMs: DAY } };
    const candidates = async () => (await retentionCandidates(pg.db, new Date(at(2).at), oneDay.policy, NO_LIMIT)).length;
    const waiting = await failedJobs(RETENTION_BATCH.examined + 10);
    const [merged] = await failedJobs(1, "merged");
    const keptBefore = (await candidates()) - 1;
    expect(keptBefore).toBeGreaterThanOrEqual(waiting.length);

    const first = await retention(oneDay, at(2));
    expect(first.jobs, "the first run stops at the examine cap, before the merged job").toEqual({ kept: RETENTION_BATCH.examined });
    const second = await retention(oneDay, at(2));
    expect(second.jobs, "the second run takes the rest instead of the same jobs again").toEqual({ kept: keptBefore - RETENTION_BATCH.examined, archived: 1 });
    expect((await stateOf([merged!])).jobs[0]?.archivedAt).toBeInstanceOf(Date);
    expect(await loadRetentionCursor(pg.db), "a run that reached the end starts the next one from the oldest candidate").toBeNull();
  }, 120_000);
});

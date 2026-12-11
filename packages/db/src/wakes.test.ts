import { type JobId, RepoFullName, SandboxId, SnapshotId, type TurnId } from "@factory/core";
import { describeDb, freshDatabase, type TestDatabase, NO_LIMIT, started } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { claimJob } from "./jobs";
import { loadJobProgress } from "./job-progress";
import { migrate } from "./migrate";
import { createDatabase, type Database } from "./pool";
import { seedRepo } from "./repos";
import { jobWakes } from "./schema";
import { loadTurnProgress, recordTurnFact, type TurnFact } from "./turns";
import { dueWakes, scheduleWake } from "./wakes";

const sandboxId = SandboxId.parse("sbx-wake1");

describeDb("job_wakes on Postgres", () => {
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

  async function runningTurn(): Promise<{ job: JobId; turn: TurnId }> {
    const c = await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Wake me", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, NO_LIMIT).then(started);
    for (const fact of [
      { kind: "sandbox_reserved", name: "fx-wake", recipeHash: null },
      { kind: "sandbox_attached", name: "fx-wake", sandboxId, snapshotId: SnapshotId.parse("snp-wake1"), credential: "proxy" },
      { kind: "workspace_prepared", path: "/workspace/wake", baseSha: "c".repeat(40), mode: "clone" },
      { kind: "turn_started", runId: "trn-1", sandboxId, deadline: new Date(Date.now() + 60_000), credential: "proxy" },
    ] satisfies TurnFact[]) {
      expect(await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), fact)).toBe("recorded");
    }
    return c;
  }

  const wakeRow = async (job: JobId) => (await pg.db.select().from(jobWakes).where(eq(jobWakes.job, job)))[0];

  test("scheduleWake returns moved when a turn_ended on the attempt stream woke the job after the load", async () => {
    const { job, turn } = await runningTurn();
    const loaded = await loadJobProgress(pg.db, job, NO_LIMIT);
    expect(loaded.live?.state).toBe("running");
    await recordTurnFact(pg.db, await loadTurnProgress(pg.db, turn), { kind: "turn_ended", outcome: "done", lastSeq: 0, costUsd: null });
    expect((await loadJobProgress(pg.db, job, NO_LIMIT)).job.version, "a done turn moves no stage, so the job stream did not move").toBe(loaded.job.version);

    expect(await scheduleWake(pg.db, loaded, null)).toBe("moved");
    expect((await wakeRow(job))?.wakeAt, "the turn's wake is still due").not.toBeNull();

    expect(await scheduleWake(pg.db, await loadJobProgress(pg.db, job, NO_LIMIT), null)).toBe("settled");
    expect((await wakeRow(job))?.wakeAt).toBeNull();
  });

  test("scheduleWake creates the row on a job no fact has woken yet, and a second exit on the same load moves", async () => {
    const { job } = await runningTurn();
    await pg.db.delete(jobWakes).where(eq(jobWakes.job, job));
    const loaded = await loadJobProgress(pg.db, job, NO_LIMIT);
    expect(loaded.wake.version).toBe(0);
    const at = new Date("2026-11-29T10:00:00Z");
    expect(await scheduleWake(pg.db, loaded, at)).toBe("settled");
    expect(await wakeRow(job)).toEqual({ job, wakeAt: at, hintedAt: null, version: 1 });
    expect(await scheduleWake(pg.db, loaded, null)).toBe("moved");
  });

  test("dueWakes orders by wake_at and honors the limit", async () => {
    const at = (minute: number) => new Date(Date.UTC(2001, 0, 1, 0, minute));
    const [a, b, c, d] = await Promise.all([runningTurn(), runningTurn(), runningTurn(), runningTurn()]).then((all) => all.map((t) => t.job));
    for (const [job, wakeAt] of [[a, at(3)], [b, at(1)], [c, at(2)], [d, null]] as const) {
      await pg.db.update(jobWakes).set({ wakeAt }).where(eq(jobWakes.job, job!));
    }
    expect(await dueWakes(pg.db, at(2), 10)).toEqual([{ job: b!, wakeAt: at(1) }, { job: c!, wakeAt: at(2) }]);
    expect(await dueWakes(pg.db, at(5), 2)).toEqual([{ job: b!, wakeAt: at(1) }, { job: c!, wakeAt: at(2) }]);
    expect(await dueWakes(pg.db, at(5), 3)).toEqual([{ job: b!, wakeAt: at(1) }, { job: c!, wakeAt: at(2) }, { job: a!, wakeAt: at(3) }]);
    expect(await dueWakes(pg.db, at(0), 10)).toEqual([]);
  });

  test("a claim that finds no slot leaves its job due, so a lost first kick is not lost", async () => {
    const queued = await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "No slot", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, 0);
    expect(queued.turn).toBeNull();
    expect((await wakeRow(queued.job))?.wakeAt).not.toBeNull();
    expect((await dueWakes(pg.db, new Date(Date.now() + 1_000), 1_000)).map((w) => w.job)).toContain(queued.job);
  });
});

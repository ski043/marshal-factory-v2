import { type JobId, RepoFullName, SandboxId, SnapshotId, type TurnId } from "@factory/core";
import { describeDb, freshDatabase, type TestDatabase, NO_LIMIT, started } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { claimJob } from "./jobs";
import { loadJobProgress } from "./job-progress";
import { migrate } from "./migrate";
import { createDatabase, type Database } from "./pool";
import { jobWakes } from "./schema";
import { loadTurnProgress, recordTurnFact, type TurnFact } from "./turns";
import { scheduleWake } from "./wakes";

const sandboxId = SandboxId.parse("sbx-wake1");

describeDb("job_wakes on Postgres", () => {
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

  async function runningTurn(): Promise<{ job: JobId; turn: TurnId }> {
    const c = await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Wake me", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, NO_LIMIT).then(started);
    for (const fact of [
      { kind: "sandbox_reserved", name: "fx-wake" },
      { kind: "sandbox_attached", name: "fx-wake", sandboxId, snapshotId: SnapshotId.parse("snp-wake1") },
      { kind: "workspace_prepared", path: "/workspace/wake", baseSha: "c".repeat(40), mode: "clone" },
      { kind: "turn_started", runId: "trn-1", sandboxId, deadline: new Date(Date.now() + 60_000) },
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
    expect(await wakeRow(job)).toEqual({ job, wakeAt: at, version: 1 });
    expect(await scheduleWake(pg.db, loaded, null)).toBe("moved");
  });
});

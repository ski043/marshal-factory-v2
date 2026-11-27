import { RepoFullName, SandboxId, SnapshotId } from "@factory/core";
import { sandboxReleased } from "@factory/events";
import { describeDb, freshDatabase, type TestDatabase, NO_LIMIT, started } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { claimJob } from "./jobs";
import { loadJobProgress, recordJobFact } from "./job-progress";
import { migrate } from "./migrate";
import { createDatabase, type Database } from "./pool";
import { readStream } from "./read";
import { loadPrHandoff, recordPrResult } from "./pr";
import { jobStream } from "./streams";
import { loadTurnProgress, recordTurnFact, type TurnFact } from "./turns";

const sandboxId = SandboxId.parse("sbx-prog1");

describeDb("loadJobProgress and recordJobFact on Postgres", () => {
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

  async function failedTurn() {
    const c = await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Fail", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, NO_LIMIT).then(started);
    for (const fact of [
      { kind: "sandbox_reserved", name: "fx-prog" },
      { kind: "sandbox_attached", name: "fx-prog", sandboxId, snapshotId: SnapshotId.parse("snp-prog1") },
      { kind: "turn_ended", outcome: "failed_start", lastSeq: 0, costUsd: null },
    ] satisfies TurnFact[]) {
      expect(await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), fact)).toBe("recorded");
    }
    return c;
  }

  test("loadJobProgress folds the stage cause, the sandbox and the turn", async () => {
    const c = await failedTurn();
    const p = await loadJobProgress(pg.db, c.job, NO_LIMIT);
    expect(p.job).toMatchObject({ stage: "failed", stageCause: "turn_failed" });
    expect(p.attempt).toMatchObject({ sandbox: { state: "attached", sandboxId }, released: false, turns: [{ id: c.turn, n: 1, state: "failed", dispatch: null, pr: "none" }] });
    expect(p.live).toBeNull();
    expect(p.wake.version, "turn 1's request and turn_ended each woke the job").toBe(2);
  });

  test("recordJobFact returns conflict when the job stream moved", async () => {
    const c = await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Stop", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, NO_LIMIT).then(started);
    for (const fact of [
      { kind: "sandbox_reserved", name: "fx-prog" },
      { kind: "sandbox_attached", name: "fx-prog", sandboxId, snapshotId: SnapshotId.parse("snp-prog1") },
    ] satisfies TurnFact[]) {
      await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), fact);
    }
    const stale = await loadJobProgress(pg.db, c.job, NO_LIMIT);
    await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), { kind: "turn_ended", outcome: "cancelled", lastSeq: 0, costUsd: null });

    expect(await recordJobFact(pg.db, stale, { kind: "sandbox_released", sandboxId })).toBe("conflict");
    const fresh = await loadJobProgress(pg.db, c.job, NO_LIMIT);
    expect(await recordJobFact(pg.db, fresh, { kind: "sandbox_released", sandboxId })).toBe("recorded");
    expect(await recordJobFact(pg.db, fresh, { kind: "sandbox_released", sandboxId }), "the per-attempt key returns the first").toBe("already");
    expect((await readStream(pg.db, jobStream(c.job))).filter((e) => e.type === sandboxReleased.type)).toHaveLength(1);
    expect((await loadJobProgress(pg.db, c.job, NO_LIMIT)).attempt.released).toBe(true);
  });

  test("a pr.dispatched recorded after its run's pr.opened leaves the turn opened", async () => {
    const c = await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Open", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, NO_LIMIT).then(started);
    await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), { kind: "sandbox_reserved", name: "fx-prog" });
    await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), { kind: "sandbox_attached", name: "fx-prog", sandboxId, snapshotId: SnapshotId.parse("snp-prog1") });
    await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), { kind: "workspace_prepared", path: "/workspace/p", baseSha: "c".repeat(40), mode: "clone" });
    await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), { kind: "turn_started", runId: "trn-t", sandboxId, deadline: new Date(Date.now() + 60_000) });
    await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), { kind: "turn_ended", outcome: "done", lastSeq: 0, costUsd: null });
    const handoff = await loadPrHandoff(pg.db, { job: c.job, attempt: c.attempt, turn: c.turn, requestSeq: null });
    await recordPrResult(pg.db, handoff, { kind: "opened", number: 7, url: "https://github.com/acme/web/pull/7", headSha: "d".repeat(40) }, "trn-pr-1");
    await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), { kind: "pr_dispatched", requestSeq: null, runId: "trn-pr-1", generation: 1 });
    expect((await loadJobProgress(pg.db, c.job, NO_LIMIT)).attempt.turns).toMatchObject([{ pr: "opened" }]);
  });
});

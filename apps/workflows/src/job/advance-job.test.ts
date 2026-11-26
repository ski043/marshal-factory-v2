import { JOB_LIMITS, RepoFullName, type RunStatus, SandboxId, SnapshotId, type TaskName, type TaskStarter, type TurnId } from "@factory/core";
import { type Claimed, claimJob, createDatabase, type Database, loadPrHandoff, loadTurnProgress, otherLiveJobs, readStream, recordIntent, recordPrResult, recordTurnFact, schema, type TurnFact } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { describeDb, freshDatabase, NO_LIMIT, started, type Started, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { advanceJob } from "./advance-job";
import { noJobCrash } from "./crash";
import type { JobDeps } from "./deps";

const sandboxId = SandboxId.parse("sbx-reactor1");

function fakeRender(startedRunsLive = false): TaskStarter & { starts: { task: TaskName; key: string }[] } {
  const runs = new Map<string, string>();
  const starts: { task: TaskName; key: string }[] = [];
  return {
    starts,
    async start(task, _args, key) {
      starts.push({ task, key });
      await Bun.sleep(5);
      if (!runs.has(key)) runs.set(key, `trn-${runs.size + 1}`);
      return { runId: runs.get(key)! };
    },
    status: async (runId): Promise<RunStatus> => (startedRunsLive && [...runs.values()].includes(runId) ? "running" : "failed"),
  };
}

describeDb("advanceJob against Postgres", () => {
  let database: TestDatabase;
  let pg: Database;
  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 8);
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  function deps(tasks = fakeRender()) {
    const terminated: SandboxId[] = [];
    const d: JobDeps = { db: pg.db, tasks, maxRunning: NO_LIMIT, sandboxes: { terminate: async (id) => void terminated.push(id) }, crash: noJobCrash, clock: () => new Date(), log: () => {} };
    return { deps: d, tasks, terminated };
  }

  const claim = () => claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Create hello.txt", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, NO_LIMIT).then(started);

  async function record(turn: TurnId, facts: TurnFact[]) {
    for (const fact of facts) expect(await recordTurnFact(pg.db, await loadTurnProgress(pg.db, turn), fact)).toBe("recorded");
  }

  const attached: TurnFact[] = [
    { kind: "sandbox_reserved", name: "fx-reactor" },
    { kind: "sandbox_attached", name: "fx-reactor", sandboxId, snapshotId: SnapshotId.parse("snp-reactor1") },
    { kind: "workspace_prepared", path: "/workspace/reactor", baseSha: "e".repeat(40), mode: "clone" },
    { kind: "turn_started", runId: "trn-turn", sandboxId, deadline: new Date(Date.now() + 3_600_000) },
  ];

  const jobFacts = async (c: Started<Claimed>, type: string) => (await readStream(pg.db, `job:${c.job}`)).filter((e) => e.type === type);
  const attemptFacts = async (c: Started<Claimed>, type: string) => (await readStream(pg.db, `attempt:${c.job}#1`)).filter((e) => e.type === type);

  test("two reactors kicked at once for a stopped job release its sandbox once and both wait settled", async () => {
    const c = await claim();
    await record(c.turn, [...attached, { kind: "turn_ended", outcome: "cancelled", lastSeq: 0, costUsd: null }]);
    const { deps: d, terminated } = deps();
    expect(await Promise.all([advanceJob(d, { job: c.job }), advanceJob(d, { job: c.job })])).toMatchObject([{ waiting: "settled" }, { waiting: "settled" }]);
    expect(new Set(terminated)).toEqual(new Set([sandboxId]));
    expect(await jobFacts(c, "sandbox.released")).toHaveLength(1);
    const [wake] = await pg.db.select().from(schema.jobWakes).where(eq(schema.jobWakes.job, c.job));
    expect(wake?.wakeAt).toBeNull();
  });

  test("a turn_failed job keeps its sandbox and schedules its release at stage_at + 3 days", async () => {
    const c = await claim();
    await record(c.turn, [...attached, { kind: "turn_ended", outcome: "failed_agent", lastSeq: 0, costUsd: null }]);
    const { deps: d, terminated } = deps();
    expect(await advanceJob(d, { job: c.job })).toMatchObject({ waiting: "kept_sandbox" });
    expect(terminated).toEqual([]);
    const [job] = await pg.db.select({ stageAt: schema.jobs.stageAt }).from(schema.jobs).where(eq(schema.jobs.id, c.job));
    const [wake] = await pg.db.select().from(schema.jobWakes).where(eq(schema.jobWakes.job, c.job));
    expect(wake?.wakeAt?.getTime()).toBe((job?.stageAt.getTime() ?? 0) + JOB_LIMITS.keptSandboxMs);
  });

  test("two kicks of a job whose pending turn has no dispatch start one runTurn run", async () => {
    const c = await claim();
    const { deps: d, tasks } = deps();
    expect(await Promise.all([advanceJob(d, { job: c.job }), advanceJob(d, { job: c.job })])).toMatchObject([{ waiting: "turn" }, { waiting: "turn" }]);
    expect(new Set(tasks.starts.map((s) => s.key))).toEqual(new Set([`runTurn:${c.turn}:1`]));
    expect(await attemptFacts(c, "turn.dispatched")).toHaveLength(1);
  });

  test("two Retry PR presses give one openPr run, generation 2, and a later kick starts nothing", async () => {
    const c = await claim();
    await record(c.turn, [...attached, { kind: "turn_ended", outcome: "done", lastSeq: 0, costUsd: null }, { kind: "pr_dispatched", requestSeq: null, runId: "trn-pr-1", generation: 1 }]);
    await recordPrResult(pg.db, await loadPrHandoff(pg.db, { job: c.job, attempt: c.attempt, turn: c.turn, requestSeq: null }), { kind: "failed", reason: "not_installed", detail: "install" }, "trn-pr-1");
    for (const requestId of ["r1", "r2"]) expect(await recordIntent(pg.db, c.job, { kind: "retry_pr", turn: c.turn, by: "owner", requestId })).toMatchObject({ ok: true });

    const { deps: d, tasks } = deps();
    expect(await advanceJob(d, { job: c.job })).toMatchObject({ waiting: "settled" });
    expect(await advanceJob(d, { job: c.job })).toMatchObject({ waiting: "settled", steps: 0 });
    expect(tasks.starts.map((s) => s.key)).toEqual([`openPr:${c.turn}:2`]);
    expect((await attemptFacts(c, "pr.dispatched")).map((e) => (e.payload as { generation?: number }).generation ?? 1)).toEqual([1, 2]);
  });

  test("a queued job's reactor waits 30 s for a slot while every slot is taken, then requests turn 1 and dispatches it once one frees", async () => {
    const holder = await claim();
    const max = await otherLiveJobs(pg.db, null);
    const queued = await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Wait for a slot", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, max);
    expect(queued.turn).toBeNull();

    const now = new Date();
    const { deps: full, tasks } = deps();
    expect(await advanceJob({ ...full, maxRunning: max, clock: () => now }, { job: queued.job })).toMatchObject({ waiting: "slot" });
    const [wake] = await pg.db.select().from(schema.jobWakes).where(eq(schema.jobWakes.job, queued.job));
    expect(wake?.wakeAt?.getTime()).toBe(now.getTime() + JOB_LIMITS.slotPollMs);
    expect(tasks.starts).toEqual([]);

    await record(holder.turn, [...attached, { kind: "turn_ended", outcome: "failed_agent", lastSeq: 0, costUsd: null }]);
    expect(await advanceJob({ ...full, maxRunning: max }, { job: queued.job })).toMatchObject({ waiting: "turn" });
    const [turn] = await pg.db.select({ id: schema.turns.id, n: schema.turns.n, prompt: schema.turns.prompt }).from(schema.turns).where(eq(schema.turns.job, queued.job));
    expect(turn).toMatchObject({ n: 1, prompt: "Wait for a slot" });
    expect(tasks.starts.map((s) => s.key)).toEqual([`runTurn:${turn?.id}:1`]);
  });

  async function retryingPr(c: Started<Claimed>) {
    await record(c.turn, [...attached, { kind: "turn_ended", outcome: "done", lastSeq: 0, costUsd: null }, { kind: "pr_dispatched", requestSeq: null, runId: "trn-pr-1", generation: 1 }]);
    await recordPrResult(pg.db, await loadPrHandoff(pg.db, { job: c.job, attempt: c.attempt, turn: c.turn, requestSeq: null }), { kind: "failed", reason: "not_installed", detail: "install" }, "trn-pr-1");
    expect(await recordIntent(pg.db, c.job, { kind: "retry_pr", turn: c.turn, by: "owner", requestId: "r0" })).toMatchObject({ ok: true });
    const tasks = fakeRender(true);
    expect(await advanceJob(deps(tasks).deps, { job: c.job })).toMatchObject({ waiting: "settled" });
    for (let i = 1; i <= 20; i++) expect(await recordIntent(pg.db, c.job, { kind: "retry_pr", turn: c.turn, by: "owner", requestId: `r${i}` })).toMatchObject({ ok: true });
    return tasks;
  }

  test("twenty retry presses during a live retry cost one step and advanceJob waits", async () => {
    const c = await claim();
    const tasks = await retryingPr(c);
    expect(await advanceJob(deps(tasks).deps, { job: c.job })).toEqual({ job: c.job, waiting: "settled", steps: 1 });
    expect(tasks.starts.map((s) => s.key)).toEqual([`openPr:${c.turn}:2`]);
  });

  test("retry presses left behind by a retry that failed for a reason a retry cannot fix leave the job waiting", async () => {
    const c = await claim();
    const tasks = await retryingPr(c);
    await recordPrResult(pg.db, await loadPrHandoff(pg.db, { job: c.job, attempt: c.attempt, turn: c.turn, requestSeq: null }), { kind: "failed", reason: "secret_in_changes", detail: "leak" }, "trn-1");
    for (let kick = 0; kick < 2; kick++) expect(await advanceJob(deps(fakeRender()).deps, { job: c.job })).toEqual({ job: c.job, waiting: "settled", steps: 1 });
    expect(tasks.starts.map((s) => s.key)).toEqual([`openPr:${c.turn}:2`]);
    expect(await attemptFacts(c, "pr.dispatched")).toHaveLength(2);
  });
});

import { DEFAULT_MAX_RUNNING, DEFAULT_SETTINGS, maxRunningJobs, type Principal, principalOf, RepoFullName, type RunStatus, type TaskStarter } from "@factory/core";
import { claimJob, createDatabase, type Database, schema, seedRepo } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { TASK_MAX } from "@factory/events";
import { describeDb, freshDatabase, started, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { IntakeDeps } from "@factory/sources";
import { NewJobForm, startJob as startForm } from "./start-job";

function renderLike(): TaskStarter & { starts: string[]; runs: Map<string, string> } {
  const runs = new Map<string, string>();
  const starts: string[] = [];
  return {
    starts,
    runs,
    async start(_task, _args, key) {
      starts.push(key);
      await Bun.sleep(5);
      if (!runs.has(key)) runs.set(key, `trn-${runs.size + 1}`);
      return { runId: runs.get(key)! };
    },
    status: async (): Promise<RunStatus> => "running",
    cancel: async () => "canceled" as const,
  };
}

const repo = RepoFullName.parse("ski043/marshal-factory-demo");

async function start(deps: IntakeDeps, owner: Principal, form: NewJobForm) {
  const result = await startForm(deps, owner, form);
  if (result.kind !== "claimed") throw new Error(`the form was refused: ${result.reason}`);
  return result.claimed;
}
const startJob = async (deps: IntakeDeps, owner: Principal, form: NewJobForm) => started(await start(deps, owner, form));

describeDb("starting a job from the New job form", () => {
  let database: TestDatabase;
  let pg: Database;
  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 6);
    await seedRepo(pg.db, repo);
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  const owner = principalOf({ id: "owner1", githubLogin: "octocat" }, "owner");
  const dispatches = (job: string) =>
    pg.db.select().from(schema.events).where(and(eq(schema.events.job, job), eq(schema.events.type, "turn.dispatched")));

  test.each([
    ["one after the other", async (submit: () => Promise<unknown>) => { await submit(); await submit(); }],
    ["at the same time", async (submit: () => Promise<unknown>) => { await Promise.all([submit(), submit()]); }],
  ])("a double submit with the same submissionId, %s, claims one job and starts one run", async (_, twice) => {
    const tasks = renderLike();
    const form = NewJobForm.parse({ repo, submissionId: randomUUID(), task: "  Create hello.txt  " });
    const deps = { db: pg.db, tasks: async () => tasks, settings: { ...DEFAULT_SETTINGS, maxRunning: 1_000 } };
    let claimed: Awaited<ReturnType<typeof startJob>> | undefined;
    await twice(async () => {
      claimed = await startJob(deps, owner, form);
    });
    const jobs = await pg.db.select().from(schema.jobs).where(eq(schema.jobs.id, claimed!.job));
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.title).toBe("Create hello.txt");
    expect(new Set(tasks.starts)).toEqual(new Set([`runTurn:${claimed!.turn}:1`]));
    expect(tasks.runs.size).toBe(1);
    expect((await dispatches(claimed!.job)).map((e) => e.idempotencyKey)).toEqual([`turn-dispatched:${claimed!.turn}:1`]);
  });

  test("Back to a spent form with a new task starts a second job, and a resubmit of that task still claims it once", async () => {
    const tasks = renderLike();
    const deps = { db: pg.db, tasks: async () => tasks, settings: { ...DEFAULT_SETTINGS, maxRunning: 1_000 } };
    const submissionId = randomUUID();
    const first = await startJob(deps, owner, NewJobForm.parse({ repo, submissionId, task: "Add a health check" }));
    const second = NewJobForm.parse({ repo, submissionId, task: "Update the README" });
    const [again, twice] = await Promise.all([startJob(deps, owner, second), startJob(deps, owner, second)]);
    expect(again.job).not.toBe(first.job);
    expect(twice).toEqual(again);
    const titles = async (job: string) => (await pg.db.select().from(schema.jobs).where(eq(schema.jobs.id, job))).map((j) => j.title);
    expect(await titles(first.job)).toEqual(["Add a health check"]);
    expect(await titles(again.job)).toEqual(["Update the README"]);
    const [turn] = await pg.db.select().from(schema.turns).where(eq(schema.turns.id, again.turn));
    expect(turn?.prompt).toBe("Update the README");
    expect(new Set(tasks.starts)).toEqual(new Set([`runTurn:${first.turn}:1`, `runTurn:${again.turn}:1`]));
  });

  test("the running-jobs limit defaults to 3 and takes a positive integer from FACTORY_MAX_RUNNING_JOBS", () => {
    expect(DEFAULT_MAX_RUNNING).toBe(3);
    expect(maxRunningJobs({})).toBe(3);
    expect(maxRunningJobs({ FACTORY_MAX_RUNNING_JOBS: "8" })).toBe(8);
    expect(maxRunningJobs({ FACTORY_MAX_RUNNING_JOBS: "500" })).toBe(50);
    for (const bad of ["0", "-1", "2.5", "lots", ""]) expect(maxRunningJobs({ FACTORY_MAX_RUNNING_JOBS: bad })).toBe(3);
  });

  test("the form refuses an empty task, a task claimJob would refuse, a missing submission id, and a missing repository", () => {
    expect(NewJobForm.safeParse({ repo, submissionId: randomUUID(), task: "   " }).error?.issues[0]?.message).toBe("Describe the task first.");
    expect(NewJobForm.safeParse({ repo, submissionId: randomUUID(), task: "x".repeat(TASK_MAX + 1) }).error?.issues[0]?.message).toContain("characters or fewer");
    expect(NewJobForm.safeParse({ repo, submissionId: randomUUID(), task: "x".repeat(TASK_MAX) }).success).toBe(true);
    expect(NewJobForm.safeParse({ repo, submissionId: null, task: "t" }).success).toBe(false);
    expect(NewJobForm.safeParse({ submissionId: randomUUID(), task: "t" }).error?.issues[0]?.message).toBe("Pick a repository.");
  });
});

describeDb("a job at the running-jobs limit, in a database no other test shares", () => {
  let database: TestDatabase;
  let pg: Database;
  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 4);
    await seedRepo(pg.db, repo);
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  const owner = principalOf({ id: "owner1", githubLogin: "octocat" }, "owner");

  test("a new job at the limit is claimed with no turn and kicks the reactor; a resubmit claims it once; a freed slot goes to it before a newer job", async () => {
    const tasks = renderLike();
    const deps = { db: pg.db, tasks: async () => tasks, settings: { ...DEFAULT_SETTINGS, maxRunning: 2 } };
    const a = await startJob(deps, owner, NewJobForm.parse({ repo, submissionId: randomUUID(), task: "one" }));
    await startJob(deps, owner, NewJobForm.parse({ repo, submissionId: randomUUID(), task: "two" }));

    const third = NewJobForm.parse({ repo, submissionId: randomUUID(), task: "three" });
    const queued = await start(deps, owner, third);
    expect(queued.turn).toBeNull();
    expect(await pg.db.select({ stage: schema.jobs.stage }).from(schema.jobs).where(eq(schema.jobs.id, queued.job))).toEqual([{ stage: "queued" }]);
    expect(await pg.db.select().from(schema.turns).where(eq(schema.turns.job, queued.job))).toEqual([]);
    expect(tasks.starts.filter((key) => !key.startsWith("runTurn:"))).toEqual([`advanceJob:${queued.job}:claim:${queued.job}`]);
    expect(await start(deps, owner, third)).toEqual(queued);

    await pg.db.update(schema.turns).set({ state: "done" }).where(eq(schema.turns.id, a.turn));
    expect((await start(deps, owner, NewJobForm.parse({ repo, submissionId: randomUUID(), task: "four" }))).turn, "the older queued job owns the freed slot").toBeNull();
    expect((await start(deps, owner, third)).turn).not.toBeNull();
  });
});

describeDb("a lost kick to the oldest waiting job", () => {
  let database: TestDatabase;
  let pg: Database;
  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 4);
    await seedRepo(pg.db, repo);
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  test("a new job refused for an older waiter kicks that waiter, so one lost kick cannot stall the queue", async () => {
    const tasks = renderLike();
    const deps = { db: pg.db, tasks: async () => tasks, settings: { ...DEFAULT_SETTINGS, maxRunning: 1 } };
    const owner = principalOf({ id: "owner1", githubLogin: "octocat" }, "owner");
    const a = await startJob(deps, owner, NewJobForm.parse({ repo, submissionId: randomUUID(), task: "A" }));
    const b = await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "B", repo, claimedBy: "octocat" }, deps.settings.maxRunning);
    expect(b.turn).toBeNull();
    expect(await pg.db.select({ job: schema.jobWakes.job }).from(schema.jobWakes).where(eq(schema.jobWakes.job, b.job)), "the cron can find a job that got no slot").toEqual([{ job: b.job }]);

    await pg.db.update(schema.turns).set({ state: "done" }).where(eq(schema.turns.id, a.turn));
    tasks.starts.length = 0;
    const d = await start(deps, owner, NewJobForm.parse({ repo, submissionId: randomUUID(), task: "D" }));
    expect(d.turn, "the free slot belongs to B").toBeNull();
    expect(tasks.starts).toEqual([`advanceJob:${d.job}:claim:${d.job}`, `advanceJob:${b.job}:slot:${d.job}`]);
  });
});

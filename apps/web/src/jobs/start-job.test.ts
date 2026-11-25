import { RepoFullName, type RunStatus, type TaskStarter } from "@factory/core";
import { createDatabase, type Database, schema } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { TASK_MAX } from "@factory/events";
import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { capacityError, DEFAULT_MAX_RUNNING, maxRunningJobs, NewJobForm, startJob as start, type StartJobDeps } from "./start-job";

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
  };
}

const startJob = async (deps: StartJobDeps, owner: { githubLogin: string }, form: NewJobForm) => {
  const started = await start(deps, owner, form);
  if (started.kind !== "claimed") throw new Error(capacityError(started));
  return started.claimed;
};

describeDb("starting a job from the New job form", () => {
  let database: TestDatabase;
  let pg: Database;
  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 6);
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  const owner = { githubLogin: "octocat" };
  const dispatches = (job: string) =>
    pg.db.select().from(schema.events).where(and(eq(schema.events.job, job), eq(schema.events.type, "turn.dispatched")));

  test.each([
    ["one after the other", async (submit: () => Promise<unknown>) => { await submit(); await submit(); }],
    ["at the same time", async (submit: () => Promise<unknown>) => { await Promise.all([submit(), submit()]); }],
  ])("a double submit with the same submissionId, %s, claims one job and starts one run", async (_, twice) => {
    const tasks = renderLike();
    const form = NewJobForm.parse({ submissionId: randomUUID(), task: "  Create hello.txt  " });
    const deps = { db: pg.db, tasks: async () => tasks, repo: RepoFullName.parse("ski043/marshal-factory-demo"), maxRunning: 1_000 };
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
    const deps = { db: pg.db, tasks: async () => tasks, repo: RepoFullName.parse("ski043/marshal-factory-demo"), maxRunning: 1_000 };
    const submissionId = randomUUID();
    const first = await startJob(deps, owner, NewJobForm.parse({ submissionId, task: "Add a health check" }));
    const second = NewJobForm.parse({ submissionId, task: "Update the README" });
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

  test("a start that fails leaves the claimed turn pending with no run, for Resume to repair", async () => {
    const form = NewJobForm.parse({ submissionId: randomUUID(), task: "t" });
    const errors: string[] = [];
    const claimed = await startJob(
      { db: pg.db, tasks: async () => Promise.reject(new Error("Render API 503")), repo: RepoFullName.parse("ski043/marshal-factory-demo"), maxRunning: 1_000, log: (msg) => errors.push(msg) },
      owner,
      form,
    );
    expect(errors).toHaveLength(1);
    expect(await dispatches(claimed.job)).toHaveLength(0);
    const [turn] = await pg.db.select().from(schema.turns).where(eq(schema.turns.id, claimed.turn));
    expect(turn?.state).toBe("pending");
  });

  test("refuses a new job once the running jobs reach the limit, still claims a resubmit of a job it already has, and starts again once one ends", async () => {
    const tasks = renderLike();
    const base = { db: pg.db, tasks: async () => tasks, repo: RepoFullName.parse("ski043/marshal-factory-demo") };
    const live = async () => (await pg.db.select({ job: schema.turns.job }).from(schema.turns).where(inArray(schema.turns.state, ["pending", "running"]))).length;
    const deps = { ...base, maxRunning: (await live()) + 2 };
    const first = NewJobForm.parse({ submissionId: randomUUID(), task: "one" });
    const a = await start(deps, owner, first);
    expect((await start(deps, owner, NewJobForm.parse({ submissionId: randomUUID(), task: "two" }))).kind).toBe("claimed");

    const refused = await start(deps, owner, NewJobForm.parse({ submissionId: randomUUID(), task: "three" }));
    expect(refused).toEqual({ kind: "at_capacity", running: deps.maxRunning, max: deps.maxRunning });
    expect(capacityError(refused as Extract<typeof refused, { kind: "at_capacity" }>)).toContain("FACTORY_MAX_RUNNING_JOBS");
    expect(await pg.db.select().from(schema.jobs).where(eq(schema.jobs.title, "three"))).toEqual([]);
    expect(await start(deps, owner, first)).toEqual(a);

    if (a.kind !== "claimed") throw new Error("the first job was refused");
    await pg.db.update(schema.turns).set({ state: "done" }).where(eq(schema.turns.id, a.claimed.turn));
    expect((await start(deps, owner, NewJobForm.parse({ submissionId: randomUUID(), task: "three" }))).kind).toBe("claimed");
  });

  test("the running-jobs limit defaults to 3 and takes a positive integer from FACTORY_MAX_RUNNING_JOBS", () => {
    expect(DEFAULT_MAX_RUNNING).toBe(3);
    expect(maxRunningJobs({})).toBe(3);
    expect(maxRunningJobs({ FACTORY_MAX_RUNNING_JOBS: "8" })).toBe(8);
    for (const bad of ["0", "-1", "2.5", "lots", ""]) expect(maxRunningJobs({ FACTORY_MAX_RUNNING_JOBS: bad })).toBe(3);
  });

  test("the form refuses an empty task, a task claimJob would refuse, and a missing submission id", () => {
    expect(NewJobForm.safeParse({ submissionId: randomUUID(), task: "   " }).error?.issues[0]?.message).toBe("Describe the task first.");
    expect(NewJobForm.safeParse({ submissionId: randomUUID(), task: "x".repeat(TASK_MAX + 1) }).error?.issues[0]?.message).toContain("characters or fewer");
    expect(NewJobForm.safeParse({ submissionId: randomUUID(), task: "x".repeat(TASK_MAX) }).success).toBe(true);
    expect(NewJobForm.safeParse({ submissionId: null, task: "t" }).success).toBe(false);
  });
});

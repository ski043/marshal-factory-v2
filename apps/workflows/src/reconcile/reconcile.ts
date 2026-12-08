import { baseBuildKey, baseBuildState, POLL_EVERY_MINUTES, pollSourcesKey, type ProvisionHash, type SandboxGroupId, type SandboxOwner, sweepDecision, type SweepReason, syncRepoKey, type TaskStarter, wakeKick } from "@factory/core";
import { abandonStaleBaseSnapshotBuilds, baseSnapshotStatuses, type Db, dueWakes, kickJob, pruneTaskAttempts, sandboxOwners, unreadRecipeRepos } from "@factory/db";
import { BUILD_LEASE, SANDBOX_STATUSES, type SandboxClient, terminateBuilder } from "@factory/sandbox";
import { z } from "zod";

export const ReconcileInput = z.strictObject({ at: z.iso.datetime({ offset: true }) });
export type ReconcileInput = z.infer<typeof ReconcileInput>;

/** 40 kicks, 5 recipe reads and the sources poll leave 4 of Hobby's 50 root-run starts a minute for web kicks and hints. */
export const RECONCILE = { kicksPerTick: 40, recipeReadsPerTick: 5, sweepEveryMinutes: 10, pruneEveryMinutes: 60 } as const;

const LIVE_SANDBOX = SANDBOX_STATUSES.filter((status) => status !== "terminated");

export interface ReconcileDeps {
  db: Db;
  tasks: TaskStarter;
  sandboxes: Pick<SandboxClient, "listAll" | "listFirstPage" | "terminate">;
  baseTarget: () => Promise<{ provisionHash: ProvisionHash; groupId: SandboxGroupId }>;
  clock: () => Date;
  log: (msg: string, fields?: Record<string, unknown>) => void;
}

type Step<T> = T | { error: string };
type Scheduled<T> = Step<T> | "not_this_minute";

export interface ReconcileTick {
  kicks: Step<{ due: number; kicked: number; lagMs: number | null }>;
  builds: Step<{ abandoned: number; base: "ready" | "building" | "started" | "exhausted" }>;
  recipes: Step<{ unread: number; started: number }>;
  sweep: Scheduled<{ listed: number; swept: Partial<Record<SweepReason, number>> }>;
  prune: Scheduled<{ deleted: number }>;
  poll: Scheduled<{ runId: string }>;
}

async function isolated<T>(run: () => Promise<T>): Promise<Step<T>> {
  try {
    return await run();
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

const every = (at: Date, minutes: number) => Math.floor(at.getTime() / 60_000) % minutes === 0;

async function kickDueJobs(deps: ReconcileDeps) {
  const now = deps.clock();
  const due = await dueWakes(deps.db, now, RECONCILE.kicksPerTick);
  let kicked = 0;
  for (const wake of due) if (await kickJob(deps.tasks, wake.job, wakeKick(wake.wakeAt, now))) kicked++;
  return { due: due.length, kicked, lagMs: due[0] ? now.getTime() - due[0].wakeAt.getTime() : null };
}

async function settleBaseBuilds(deps: ReconcileDeps, at: Date) {
  const abandoned = await abandonStaleBaseSnapshotBuilds(deps.db, BUILD_LEASE.staleMs);
  for (const id of abandoned) await terminateBuilder(deps.sandboxes, id, deps.log);
  const { provisionHash, groupId } = await deps.baseTarget();
  const statuses = await baseSnapshotStatuses(deps.db, provisionHash, groupId);
  const state = baseBuildState(statuses);
  if (state.kind !== "missing") return { abandoned: abandoned.length, base: state.kind };
  await deps.tasks.start("buildBaseSnapshot", [], baseBuildKey(provisionHash, groupId, statuses.length, at));
  return { abandoned: abandoned.length, base: "started" as const };
}

async function readUnreadRecipes(deps: ReconcileDeps) {
  const unread = await unreadRecipeRepos(deps.db);
  const at = deps.clock();
  // A read that keeps failing stays unread; rotating the window by the minute keeps it from starving the repos behind it.
  const start = unread.length > 0 ? (Math.floor(at.getTime() / 60_000) * RECONCILE.recipeReadsPerTick) % unread.length : 0;
  const batch = [...unread, ...unread].slice(start, start + Math.min(RECONCILE.recipeReadsPerTick, unread.length));
  for (const repo of batch) await deps.tasks.start("syncRepo", [{ repo }], syncRepoKey(repo, { cause: "reconcile", at }));
  return { unread: unread.length, started: batch.length };
}

async function sweepOrphans(deps: ReconcileDeps) {
  const listed = await deps.sandboxes.listAll({ status: LIVE_SANDBOX });
  const owners = await sandboxOwners(deps.db, listed.flatMap((s) => (s.name ? [s.name] : [])));
  const swept: Partial<Record<SweepReason, number>> = {};
  const now = deps.clock();
  for (const sandbox of listed) {
    if (!sandbox.name || !sandbox.createdAt) continue;
    const owner: SandboxOwner = owners.get(sandbox.name) ?? { kind: "none" };
    const decision = sweepDecision({ id: sandbox.id, name: sandbox.name, createdAt: sandbox.createdAt }, owner, now);
    if (!decision.sweep) continue;
    await deps.sandboxes.terminate(sandbox.id);
    deps.log("reconcile swept a sandbox", { sandboxId: sandbox.id, name: sandbox.name, reason: decision.reason });
    swept[decision.reason] = (swept[decision.reason] ?? 0) + 1;
  }
  return { listed: listed.length, swept };
}

export async function reconcile(deps: ReconcileDeps, input: ReconcileInput): Promise<ReconcileTick> {
  const at = new Date(input.at);
  const tick: ReconcileTick = {
    kicks: await isolated(() => kickDueJobs(deps)),
    builds: await isolated(() => settleBaseBuilds(deps, at)),
    recipes: await isolated(() => readUnreadRecipes(deps)),
    sweep: every(at, RECONCILE.sweepEveryMinutes) ? await isolated(() => sweepOrphans(deps)) : "not_this_minute",
    prune: every(at, RECONCILE.pruneEveryMinutes) ? await isolated(async () => ({ deleted: await pruneTaskAttempts(deps.db) })) : "not_this_minute",
    poll: every(at, POLL_EVERY_MINUTES) ? await isolated(() => deps.tasks.start("pollSources", [{ at: input.at }], pollSourcesKey(at))) : "not_this_minute",
  };
  deps.log("reconcile tick", { at: input.at, ...tick });
  return tick;
}

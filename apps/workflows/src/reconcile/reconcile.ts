import {
  baseBuildKey,
  POLL_EVERY_MINUTES,
  pollSourcesKey,
  retentionKey,
  snapshotBuildState,
  type ProvisionHash,
  SandboxGroupId,
  type SandboxOwner,
  type StepFailure,
  stepFailure,
  sweepDecision,
  type SweepGroup,
  type SweepReading,
  syncRepoKey,
  type TaskStarter,
  tickSteps,
  wakeKick,
} from "@factory/core";
import { abandonStaleBaseSnapshotBuilds, abandonStaleWarmSnapshotBuilds, baseSnapshotStatuses, type Db, dueWakes, kickJob, pruneTaskAttempts, readHeartbeats, recordHeartbeat, sandboxOwners, undeletedWarmSnapshots, unreadRecipeRepos, warmTargets } from "@factory/db";
import { BUILD_LEASE, factoryGroupIn, SANDBOX_STATUSES, type SandboxClient, type SandboxInfo, terminateBuilder } from "@factory/sandbox";
import { z } from "zod";
import { deleteWarmSnapshots, ensureWarmBuild, type WarmStart } from "../warm/build-warm-snapshot";

export const ReconcileInput = z.strictObject({ at: z.iso.datetime({ offset: true }) });
export type ReconcileInput = z.infer<typeof ReconcileInput>;

/** 38 kicks, 5 recipe reads, 2 warm builds and the sources poll leave 4 of Hobby's 50 root-run starts a minute for web kicks and hints. */
export const RECONCILE = { kicksPerTick: 38, recipeReadsPerTick: 5, warmBuildsPerTick: 2, warmDeletesPerTick: 10, sweepEveryMinutes: 10, pruneEveryMinutes: 60, retentionMinute: 2 } as const;

const LIVE_SANDBOX = SANDBOX_STATUSES.filter((status) => status !== "terminated");

export interface ReconcileDeps {
  db: Db;
  tasks: TaskStarter;
  sandboxes: Pick<SandboxClient, "listAll" | "listFirstPage" | "terminate" | "deleteSnapshot" | "groups">;
  baseTarget: () => Promise<{ provisionHash: ProvisionHash; groupId: SandboxGroupId }>;
  unparsedGroupId: string | undefined;
  clock: () => Date;
  log: (msg: string, fields?: Record<string, unknown>) => void;
}

type Step<T> = T | StepFailure;
type Scheduled<T> = Step<T> | "not_this_minute";

export interface ReconcileTick {
  kicks: Step<{ due: number; kicked: number; lagMs: number | null }>;
  builds: Step<{ abandoned: number; base: "ready" | "building" | "started" | "exhausted" }>;
  recipes: Step<{ unread: number; started: number }>;
  warm: Step<{ abandoned: number; deleted: number; repos: number; started: number }>;
  sweep: Scheduled<SweepReading>;
  prune: Scheduled<{ deleted: number }>;
  poll: Scheduled<{ runId: string }>;
  retention: Scheduled<{ runId: string }>;
}

async function isolated<T>(run: () => Promise<T>): Promise<Step<T>> {
  try {
    return await run();
  } catch (error) {
    return stepFailure(error);
  }
}

const every = (at: Date, minutes: number, offset = 0) => Math.floor(at.getTime() / 60_000) % minutes === offset;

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
  const state = snapshotBuildState(statuses);
  if (state.kind !== "missing") return { abandoned: abandoned.length, base: state.kind };
  await deps.tasks.start("buildBaseSnapshot", [], baseBuildKey(provisionHash, groupId, statuses.length, at));
  return { abandoned: abandoned.length, base: "started" as const };
}

/** Every item, starting `step` further along each minute, so items that keep failing do not starve the ones behind them. */
const rotated = <T>(items: readonly T[], at: Date, step: number): T[] => {
  const start = items.length > 0 ? (Math.floor(at.getTime() / 60_000) * step) % items.length : 0;
  return [...items.slice(start), ...items.slice(0, start)];
};

async function readUnreadRecipes(deps: ReconcileDeps) {
  const unread = await unreadRecipeRepos(deps.db);
  const at = deps.clock();
  const batch = rotated(unread, at, RECONCILE.recipeReadsPerTick).slice(0, RECONCILE.recipeReadsPerTick);
  for (const repo of batch) await deps.tasks.start("syncRepo", [{ repo }], syncRepoKey(repo, { cause: "reconcile", at }));
  return { unread: unread.length, started: batch.length };
}

/**
 * Abandons stuck warm builds, deletes retired warm snapshots Render has not confirmed deleted, and starts a build for a
 * repo whose current warm key has none, at most two a minute. A repo whose builds failed three times in a row waits for
 * a new key or the Rebuild button.
 */
async function settleWarmSnapshots(deps: ReconcileDeps, at: Date) {
  const abandoned = await abandonStaleWarmSnapshotBuilds(deps.db, BUILD_LEASE.staleMs);
  for (const id of abandoned) await terminateBuilder(deps.sandboxes, id, deps.log);
  const deleted = await deleteWarmSnapshots(deps, await undeletedWarmSnapshots(deps.db, RECONCILE.warmDeletesPerTick));
  const targets = await warmTargets(deps.db);
  let started = 0;
  for (const target of rotated(targets, at, RECONCILE.warmBuildsPerTick)) {
    if (started >= RECONCILE.warmBuildsPerTick) break;
    const outcome: WarmStart = await ensureWarmBuild(deps, target, at);
    if (outcome === "no_base") break;
    if (outcome === "started") started++;
  }
  return { abandoned: abandoned.length, deleted, repos: targets.length, started };
}

async function sweepAndCount(deps: ReconcileDeps, at: Date): Promise<SweepReading> {
  const listed = await deps.sandboxes.listAll({ status: LIVE_SANDBOX });
  const owners = await sandboxOwners(deps.db, listed.flatMap((s) => (s.name ? [s.name] : [])));
  const swept: SweepReading["swept"] = {};
  const terminated = new Set<string>();
  const now = deps.clock();
  for (const sandbox of listed) {
    if (!sandbox.name || !sandbox.createdAt) continue;
    const owner: SandboxOwner = owners.get(sandbox.name) ?? { kind: "none" };
    const decision = sweepDecision({ id: sandbox.id, name: sandbox.name, createdAt: sandbox.createdAt }, owner, now);
    if (!decision.sweep) continue;
    await deps.sandboxes.terminate(sandbox.id);
    terminated.add(sandbox.id);
    deps.log("reconcile swept a sandbox", { sandboxId: sandbox.id, name: sandbox.name, reason: decision.reason });
    swept[decision.reason] = (swept[decision.reason] ?? 0) + 1;
  }
  const live = listed.filter((sandbox) => !terminated.has(sandbox.id));
  const reading: SweepReading = { listed: listed.length, group: await countFactoryGroup(deps, live), swept };
  await recordHeartbeat(deps.db, { name: "sweep", detail: reading }, at);
  return reading;
}

async function countFactoryGroup(deps: ReconcileDeps, live: readonly SandboxInfo[]): Promise<SweepGroup> {
  const wanted = deps.unparsedGroupId ? SandboxGroupId.safeParse(deps.unparsedGroupId).data : "default";
  if (!wanted) return { state: "invalid_id" };
  let groups;
  try {
    groups = await deps.sandboxes.groups();
  } catch (error) {
    deps.log("reconcile could not read the sandbox groups", stepFailure(error));
    return { state: "list_failed" };
  }
  const group = factoryGroupIn(groups, wanted);
  if (!group) return { state: "not_listed" };
  return { state: "counted", inGroup: live.filter((sandbox) => sandbox.groupId === group.id).length, limit: group.concurrencyLimit };
}

export async function reconcile(deps: ReconcileDeps, input: ReconcileInput): Promise<ReconcileTick> {
  const at = new Date(input.at);
  const tick: ReconcileTick = {
    kicks: await isolated(() => kickDueJobs(deps)),
    builds: await isolated(() => settleBaseBuilds(deps, at)),
    recipes: await isolated(() => readUnreadRecipes(deps)),
    warm: await isolated(() => settleWarmSnapshots(deps, at)),
    sweep: every(at, RECONCILE.sweepEveryMinutes) ? await isolated(() => sweepAndCount(deps, at)) : "not_this_minute",
    prune: every(at, RECONCILE.pruneEveryMinutes) ? await isolated(async () => ({ deleted: await pruneTaskAttempts(deps.db) })) : "not_this_minute",
    poll: every(at, POLL_EVERY_MINUTES) ? await isolated(() => deps.tasks.start("pollSources", [{ at: input.at }], pollSourcesKey(at))) : "not_this_minute",
    retention: every(at, 60, RECONCILE.retentionMinute) ? await isolated(() => deps.tasks.start("retention", [{ at: input.at }], retentionKey(at))) : "not_this_minute",
  };
  deps.log("reconcile tick", { at: input.at, ...tick });
  const previous = (await readHeartbeats(deps.db)).tick?.steps ?? [];
  await recordHeartbeat(deps.db, { name: "reconcile", detail: tickSteps({ ...tick }, previous, at) }, at);
  return tick;
}

import type { ActorId, HarnessId, RepoFullName, Source, TaskStarter } from "@factory/core";
import { type Claimed, claimJob, type Db, isEnabledRepo, kickJob, kickWaitingJobs, reviveTurn } from "@factory/db";

export interface IntakeDeps {
  db: Db;
  tasks: () => Promise<TaskStarter>;
  maxRunning: number;
  log?: (msg: string, fields: Record<string, unknown>) => void;
}

export interface IntakeRequest {
  source: Source;
  externalId: string;
  task: string;
  repo: RepoFullName;
  by: ActorId;
  harness?: HarnessId;
  model?: string | null;
}

export type IntakeResult = { kind: "claimed"; claimed: Claimed } | { kind: "refused"; reason: "repo_unavailable" };

/** A failed dispatch is logged, never thrown: the claim stands, and the reconcile cron or the job's wake row recovers it. */
export async function intake(deps: IntakeDeps, req: IntakeRequest): Promise<IntakeResult> {
  if (!(await isEnabledRepo(deps.db, req.repo))) return { kind: "refused", reason: "repo_unavailable" };
  const claimed = await claimJob(
    deps.db,
    { source: req.source, externalId: req.externalId, task: req.task, repo: req.repo, claimedBy: req.by, harness: req.harness ?? "claude", model: req.model ?? null },
    deps.maxRunning,
  );
  try {
    const tasks = await deps.tasks();
    if (claimed.turn) await reviveTurn(deps.db, tasks, claimed.turn);
    else {
      await kickJob(tasks, claimed.job, { cause: "claim", id: claimed.job });
      await kickWaitingJobs(deps.db, tasks, deps.maxRunning, claimed.job);
    }
  } catch (error) {
    const msg = claimed.turn ? "the first run did not start; the reconcile cron dispatches it" : "the reactor was not kicked; the job's wake row stays due";
    (deps.log ?? console.error)(msg, { job: claimed.job, error: String(error) });
  }
  return { kind: "claimed", claimed };
}

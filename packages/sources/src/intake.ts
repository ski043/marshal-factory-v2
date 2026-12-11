import { type ActorId, chooseHarness, type HarnessId, type RepoFullName, repoHarness, type Source, type TaskStarter, workspaceHarness, type WorkspaceSettings } from "@factory/core";
import { type Claimed, claimJob, type Db, type Tx, enabledRepo, JobPruned, kickJob, kickWaitingJobs, reviveTurn } from "@factory/db";

export interface IntakeDeps {
  db: Db;
  tasks: () => Promise<TaskStarter>;
  settings: WorkspaceSettings;
  log?: (msg: string, fields: Record<string, unknown>) => void;
}

export interface IntakeRequest {
  source: Source;
  externalId: string;
  task: string;
  repo: RepoFullName;
  by: ActorId;
  harness?: HarnessId | undefined;
  model?: string | null;
  /** Passed to `claimJob`: a claim it refuses throws `ClaimSuperseded`. */
  holds?: (tx: Tx) => Promise<boolean>;
}

export type IntakeRefusal = "repo_unavailable" | "job_pruned";

export type IntakeResult = { kind: "claimed"; claimed: Claimed } | { kind: "refused"; reason: IntakeRefusal };

/** A failed dispatch is logged, never thrown: the claim stands, and the reconcile cron or the job's wake row recovers it. */
export async function intake(deps: IntakeDeps, req: IntakeRequest): Promise<IntakeResult> {
  const repo = await enabledRepo(deps.db, req.repo);
  if (!repo) return { kind: "refused", reason: "repo_unavailable" };
  const named = req.harness ? { harness: req.harness, model: req.model ?? null } : null;
  const { harness, model } = chooseHarness([named, null /* label, Batch 3 */, repoHarness(repo.policy), workspaceHarness(deps.settings)]);
  const claimed = await claimJob(deps.db, { source: req.source, externalId: req.externalId, task: req.task, repo: req.repo, claimedBy: req.by, harness, model }, deps.settings.maxRunning, req.holds).catch((error: unknown) => {
    if (error instanceof JobPruned) return null;
    throw error;
  });
  if (!claimed) return { kind: "refused", reason: "job_pruned" };
  try {
    const tasks = await deps.tasks();
    if (claimed.turn) await reviveTurn(deps.db, tasks, claimed.turn);
    else {
      await kickJob(tasks, claimed.job, { cause: "claim", id: claimed.job });
      await kickWaitingJobs(deps.db, tasks, deps.settings.maxRunning, claimed.job);
    }
  } catch (error) {
    const msg = claimed.turn ? "the first run did not start; the reconcile cron dispatches it" : "the reactor was not kicked; the job's wake row stays due";
    (deps.log ?? console.error)(msg, { job: claimed.job, error: String(error) });
  }
  return { kind: "claimed", claimed };
}

import type { RepoFullName, TaskStarter } from "@factory/core";
import { type Claimed, claimJob, type Db, reviveTurn } from "@factory/db";
import { TASK_MAX } from "@factory/events";
import { z } from "zod";

/** The New job form. The submission id is rendered into the form, so a second submit of the same form claims the same job. */
export const NewJobForm = z.object({
  submissionId: z.uuid(),
  task: z.string().trim().min(1, "Describe the task first.").max(TASK_MAX, `Keep the task to ${TASK_MAX.toLocaleString("en-US")} characters or fewer.`),
});
export type NewJobForm = z.infer<typeof NewJobForm>;

export interface StartJobDeps {
  db: Db;
  tasks: () => Promise<TaskStarter>;
  repo: RepoFullName;
  log?: (msg: string, fields: Record<string, unknown>) => void;
}

/**
 * Claims the job, then starts its first turn's run unless one is already alive. Both steps are keyed by
 * the submission id, so a double submit claims once and starts one run. A failed start leaves the turn
 * pending with no run, which the job page offers to Resume.
 */
export async function startJob(deps: StartJobDeps, owner: { githubLogin: string }, form: NewJobForm): Promise<Claimed> {
  const claimed = await claimJob(deps.db, { source: "dashboard", externalId: form.submissionId, task: form.task, repo: deps.repo, claimedBy: owner.githubLogin });
  try {
    await reviveTurn(deps.db, await deps.tasks(), claimed.turn);
  } catch (error) {
    (deps.log ?? console.error)("the first run did not start; the job page offers Resume", { job: claimed.job, error: String(error) });
  }
  return claimed;
}

export const jobPath = (job: string) => `/jobs/${encodeURIComponent(job)}`;

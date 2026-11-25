import type { RepoFullName, TaskStarter } from "@factory/core";
import { type Claimed, claimJob, type Db, reviveTurn } from "@factory/db";
import { TASK_MAX } from "@factory/events";
import { createHash } from "node:crypto";
import { z } from "zod";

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

function externalIdOf(submissionId: string, task: string): string {
  const hex = createHash("sha256").update(`${submissionId}\n${task}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export async function startJob(deps: StartJobDeps, owner: { githubLogin: string }, form: NewJobForm): Promise<Claimed> {
  const claimed = await claimJob(deps.db, { source: "dashboard", externalId: externalIdOf(form.submissionId, form.task), task: form.task, repo: deps.repo, claimedBy: owner.githubLogin });
  try {
    await reviveTurn(deps.db, await deps.tasks(), claimed.turn);
  } catch (error) {
    (deps.log ?? console.error)("the first run did not start; the job page offers Resume", { job: claimed.job, error: String(error) });
  }
  return claimed;
}

export const jobPath = (job: string) => `/jobs/${encodeURIComponent(job)}`;

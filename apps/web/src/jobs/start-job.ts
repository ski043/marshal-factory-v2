import { HARNESS_IDS, HARNESSES, isProviderId, offersModel, type Principal, RepoFullName, type TaskStarter } from "@factory/core";
import { type Claimed, claimJob, connectionMethod, type Db, isEnabledRepo, kickJob, kickWaitingJobs, reviveTurn } from "@factory/db";
import { TASK_MAX } from "@factory/events";
import { createHash } from "node:crypto";
import { z } from "zod";

export const NewJobForm = z
  .object({
    submissionId: z.uuid(),
    repo: z.string("Pick a repository.").pipe(RepoFullName),
    task: z.string().trim().min(1, "Describe the task first.").max(TASK_MAX, `Keep the task to ${TASK_MAX.toLocaleString("en-US")} characters or fewer.`),
    harness: z.enum(HARNESS_IDS, "Pick a harness.").default("claude"),
    model: z
      .string()
      .nullish()
      .transform((model) => model || null),
  })
  .refine((form) => offersModel(form.harness, form.model), { message: "That harness does not offer this model. Pick one from the list.", path: ["model"] });
export type NewJobForm = z.infer<typeof NewJobForm>;

export async function notConnected(db: Db, form: NewJobForm): Promise<string | null> {
  if (!isProviderId(form.harness) || (await connectionMethod(db, form.harness))) return null;
  return `${HARNESSES[form.harness].label} is not connected. Connect it on the Connect page first.`;
}

export async function repoUnavailable(db: Db, form: NewJobForm): Promise<string | null> {
  return (await isEnabledRepo(db, form.repo)) ? null : `${form.repo} is not a registered, enabled repository. Pick one from the list.`;
}

export interface StartJobDeps {
  db: Db;
  tasks: () => Promise<TaskStarter>;
  maxRunning: number;
  log?: (msg: string, fields: Record<string, unknown>) => void;
}

function externalIdOf(submissionId: string, task: string): string {
  const hex = createHash("sha256").update(`${submissionId}\n${task}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export async function startJob(deps: StartJobDeps, me: Principal, form: NewJobForm): Promise<Claimed> {
  const externalId = externalIdOf(form.submissionId, form.task);
  const claimed = await claimJob(deps.db, { source: "dashboard", externalId, task: form.task, repo: form.repo, claimedBy: me.actor, harness: form.harness, model: form.model }, deps.maxRunning);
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
  return claimed;
}

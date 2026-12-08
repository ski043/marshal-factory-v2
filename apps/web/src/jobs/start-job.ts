import { HARNESS_IDS, HARNESSES, isProviderId, offersModel, type Principal, RepoFullName } from "@factory/core";
import { connectionMethod, type Db } from "@factory/db";
import { TASK_MAX } from "@factory/events";
import { intake, type IntakeDeps, type IntakeResult, uuidOf } from "@factory/sources";
import { z } from "zod";

export const NewJobForm = z
  .object({
    submissionId: z.uuid(),
    repo: z.string("Pick a repository.").pipe(RepoFullName),
    task: z.string().trim().min(1, "Describe the task first.").max(TASK_MAX, `Keep the task to ${TASK_MAX.toLocaleString("en-US")} characters or fewer.`),
    harness: z.enum(HARNESS_IDS, "Pick a harness.").optional(),
    model: z
      .string()
      .nullish()
      .transform((model) => model || null),
  })
  .refine((form) => (form.harness === undefined ? form.model === null : offersModel(form.harness, form.model)), { message: "That harness does not offer this model. Pick one from the list.", path: ["model"] });
export type NewJobForm = z.infer<typeof NewJobForm>;

export async function notConnected(db: Db, form: NewJobForm): Promise<string | null> {
  if (form.harness === undefined || !isProviderId(form.harness) || (await connectionMethod(db, form.harness))) return null;
  return `${HARNESSES[form.harness].label} is not connected. Connect it on the Connect page first.`;
}

export function startJob(deps: IntakeDeps, me: Principal, form: NewJobForm): Promise<IntakeResult> {
  return intake(deps, { source: "dashboard", externalId: uuidOf(form.submissionId, form.task), task: form.task, repo: form.repo, by: me.actor, harness: form.harness, model: form.model });
}

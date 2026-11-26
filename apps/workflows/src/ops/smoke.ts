import { RepoFullName, type TaskStarter } from "@factory/core";
import { claimJob, type Db, dispatchTurn, kickJob } from "@factory/db";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { parseSelfKill } from "../turn/crash";

export const DEMO_REPO = "ski043/marshal-factory-demo";

export const SmokeInput = z.strictObject({
  prompt: z.string().min(1),
  model: z.string().min(1).nullish(),
  repo: RepoFullName.optional(),
  crashAt: z
    .string()
    .refine((spec) => {
      parseSelfKill(spec);
      return true;
    })
    .optional(),
  workspace: z.literal("scratch").optional(),
});

/** With no free slot the job queues and the reactor starts it later, on the default model and without the ops options. */
export async function smokeTurn(db: Db, tasks: TaskStarter, input: z.infer<typeof SmokeInput>, maxRunning: number) {
  const draft = { source: "dashboard", externalId: randomUUID(), task: input.prompt, repo: input.repo ?? RepoFullName.parse(DEMO_REPO), claimedBy: "ops", model: input.model ?? null } as const;
  const claimed = await claimJob(db, draft, maxRunning);
  if (!claimed.turn) return { ...claimed, runId: null, kicked: await kickJob(tasks, claimed.job, { cause: "claim", id: claimed.job }) };
  const ops = { ...(input.crashAt ? { crashAt: input.crashAt } : {}), ...(input.workspace ? { workspace: input.workspace } : {}) };
  const { runId } = await dispatchTurn(db, tasks, claimed.turn, { ops });
  return { ...claimed, runId };
}

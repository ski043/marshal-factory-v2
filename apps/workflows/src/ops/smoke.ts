import { RepoFullName, type TaskStarter } from "@factory/core";
import { claimJob, type Db, dispatchTurn } from "@factory/db";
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

export async function smokeTurn(db: Db, tasks: TaskStarter, input: z.infer<typeof SmokeInput>) {
  const claimed = await claimJob(db, { source: "dashboard", externalId: randomUUID(), task: input.prompt, repo: input.repo ?? RepoFullName.parse(DEMO_REPO), claimedBy: "ops", model: input.model ?? null });
  const ops = { ...(input.crashAt ? { crashAt: input.crashAt } : {}), ...(input.workspace ? { workspace: input.workspace } : {}) };
  const { runId } = await dispatchTurn(db, tasks, claimed.turn, Object.keys(ops).length > 0 ? { ops } : {});
  return { ...claimed, runId };
}

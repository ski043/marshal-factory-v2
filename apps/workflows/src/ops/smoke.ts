import { RepoFullName, type TaskStarter } from "@factory/core";
import { claimJob, type Db, dispatchTurn } from "@factory/db";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { CRASH_POINTS } from "../turn/crash";

export const DEMO_REPO = "ski043/marshal-factory-demo";

export const SmokeInput = z.strictObject({
  prompt: z.string().min(1),
  model: z.string().min(1).nullish(),
  repo: RepoFullName.optional(),
  /** `<point>[@seq<N>]`, honored only by the runTurn run this dispatches. */
  crashAt: z
    .string()
    .refine((spec) => CRASH_POINTS.some((point) => spec === point || spec.startsWith(`${point}@seq`)), "expected <point>[@seq<N>]")
    .optional(),
});

/** Claims a dashboard job for the prompt and dispatches its first turn. */
export async function smokeTurn(db: Db, tasks: TaskStarter, input: z.infer<typeof SmokeInput>) {
  const claimed = await claimJob(db, { source: "dashboard", externalId: randomUUID(), task: input.prompt, repo: input.repo ?? RepoFullName.parse(DEMO_REPO), by: "ops", model: input.model ?? null });
  const { runId } = await dispatchTurn(db, tasks, claimed.turn, input.crashAt ? { extra: { crashAt: input.crashAt } } : {});
  return { ...claimed, runId };
}

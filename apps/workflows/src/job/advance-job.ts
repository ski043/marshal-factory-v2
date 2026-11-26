import { JobId, type LiveReads, nextJobStep, type WaitReason } from "@factory/core";
import { loadJobProgress, scheduleWake } from "@factory/db";
import { z } from "zod";
import type { JobDeps } from "./deps";
import { performJobStep } from "./perform";

export const AdvanceInput = z.strictObject({ job: JobId, ops: z.strictObject({ crashAt: z.string() }).partial().optional() });
export type AdvanceInput = z.infer<typeof AdvanceInput>;

export interface AdvanceResult {
  job: JobId;
  waiting: WaitReason;
  steps: number;
}

export const MAX_STEPS_PER_RUN = 20;

/** Loads the job, asks nextJobStep for one step, performs it, and loops until the step is a wait the wake row accepts. */
export async function advanceJob(deps: JobDeps, input: AdvanceInput): Promise<AdvanceResult> {
  let reads: LiveReads = { triedRetries: new Set() };
  for (let n = 0; n < MAX_STEPS_PER_RUN; n++) {
    const progress = await loadJobProgress(deps.db, input.job);
    const step = nextJobStep(progress, reads, deps.clock());
    deps.log("job step", { job: input.job, step: step.kind, jobVersion: progress.job.version, wakeVersion: progress.wake.version });
    if (step.kind !== "wait") {
      reads = await performJobStep(deps, progress, step, reads);
      continue;
    }
    if ((await scheduleWake(deps.db, progress, step.until)) === "settled") return { job: input.job, waiting: step.on, steps: n };
  }
  throw new Error(`advanceJob ${input.job} took ${MAX_STEPS_PER_RUN} steps without waiting`);
}

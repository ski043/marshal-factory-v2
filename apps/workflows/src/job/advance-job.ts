import { freshRunMemory, JobId, type RunMemory, nextJobStep, type WaitReason } from "@factory/core";
import { dropWake, isPruned, loadJobProgress, scheduleWake } from "@factory/db";
import type { PrReader } from "@factory/github";
import { z } from "zod";
import type { JobDeps } from "./deps";
import { performJobStep } from "./perform";

export const AdvanceInput = z.strictObject({ job: JobId, ops: z.strictObject({ crashAt: z.string() }).partial().optional() });
export type AdvanceInput = z.infer<typeof AdvanceInput>;

export type AdvanceResult = { job: JobId; waiting: WaitReason; steps: number } | { job: JobId; pruned: true };

export const MAX_STEPS_PER_RUN = 20;

/** A wait this short (a pending turn about to run) sleeps in the run instead of leaving it to the cron's next minute. */
export const SHORT_WAIT = { minMs: 250, stepMs: 5_000, perRunMs: 60_000 } as const;

export async function advanceJob(given: JobDeps, input: AdvanceInput): Promise<AdvanceResult> {
  let reader: PrReader | null = null;
  let made: Promise<PrReader | null> | undefined;
  const deps: JobDeps = { ...given, prReader: () => (made ??= given.prReader().then((r) => (reader = r))) };
  try {
    return await advance(deps, input);
  } finally {
    if (reader) deps.log("github.reads", { job: input.job, ...(reader as PrReader).reads() });
  }
}

async function advance(deps: JobDeps, input: AdvanceInput): Promise<AdvanceResult> {
  if (await isPruned(deps.db, input.job)) {
    await dropWake(deps.db, input.job);
    return { job: input.job, pruned: true };
  }
  let reads: RunMemory = freshRunMemory(deps.runId);
  let slept = 0;
  for (let n = 0; n < MAX_STEPS_PER_RUN; ) {
    const progress = await loadJobProgress(deps.db, input.job, deps.maxRunning, { keptSandboxMs: deps.keptSandboxMs });
    const step = nextJobStep(progress, reads, deps.clock());
    const waited = step.kind === "wait" ? { on: step.on, ...(step.handover ? { handover: step.handover } : {}) } : {};
    deps.log("job step", { job: input.job, step: step.kind, ...waited, jobVersion: progress.job.version, wakeVersion: progress.wake.version });
    if (step.kind !== "wait") {
      reads = await performJobStep(deps, progress, step, reads);
      n++;
      continue;
    }
    const ms = step.until ? Math.max(SHORT_WAIT.minMs, step.until.getTime() - deps.clock().getTime()) : Infinity;
    if (ms <= SHORT_WAIT.stepMs && slept + ms <= SHORT_WAIT.perRunMs) {
      await deps.sleep(ms);
      slept += ms;
      continue;
    }
    if ((await scheduleWake(deps.db, progress, step.until)) === "settled") return { job: input.job, waiting: step.on, steps: n };
  }
  throw new Error(`advanceJob ${input.job} took ${MAX_STEPS_PER_RUN} steps without waiting`);
}

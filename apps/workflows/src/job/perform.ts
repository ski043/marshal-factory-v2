import type { JobProgress, JobStep, RunMemory } from "@factory/core";
import { dispatchTurn, recordJobFact, requestTurn, revivePr } from "@factory/db";
import type { JobDeps } from "./deps";

type ActiveStep = Exclude<JobStep, { kind: "wait" }>;

export async function performJobStep(deps: JobDeps, p: JobProgress, step: ActiveStep, reads: RunMemory): Promise<RunMemory> {
  switch (step.kind) {
    case "request_turn": {
      const request = { kind: step.kindOf, cause: step.cause, prompt: step.prompt, model: null, resume: "previous" } as const;
      const result = await deps.db.transaction((tx) => requestTurn(tx, p, request, deps.maxRunning));
      deps.log("reactor requested a turn", { job: p.job.id, cause: step.cause.kind, result: result.kind });
      return reads;
    }
    case "dispatch_turn": {
      const { runId } = await dispatchTurn(deps.db, deps.tasks, step.turn);
      deps.log("reactor dispatched a turn", { job: p.job.id, turn: step.turn, runId });
      await deps.crash("after-dispatch");
      return reads;
    }
    case "revive_pr": {
      const revived = await revivePr(deps.db, deps.tasks, step.turn);
      deps.log("reactor retried the PR", { job: p.job.id, turn: step.turn, request: step.requestId, revived });
      if (typeof revived === "object" && "dispatched" in revived) await deps.crash("after-revive-pr");
      return { ...reads, triedRetries: new Set([...reads.triedRetries, step.requestId]) };
    }
    case "release": {
      await deps.sandboxes.terminate(step.sandboxId);
      const recorded = await recordJobFact(deps.db, p, { kind: "sandbox_released", sandboxId: step.sandboxId });
      deps.log("reactor released the sandbox", { job: p.job.id, sandboxId: step.sandboxId, recorded });
      if (recorded === "recorded") await deps.crash("after-release");
      return reads;
    }
  }
}

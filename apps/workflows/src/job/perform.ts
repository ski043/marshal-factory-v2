import { causeKey, type JobProgress, type JobStep, type RunMemory } from "@factory/core";
import { dispatchFirstPr, dispatchTurn, endLostTurn, kickWaitingJobs, recordJobFact, requestTurn, revivePr, reviveTurn } from "@factory/db";
import type { JobDeps } from "./deps";

type ActiveStep = Exclude<JobStep, { kind: "wait" }>;

export async function performJobStep(deps: JobDeps, p: JobProgress, step: ActiveStep, reads: RunMemory): Promise<RunMemory> {
  switch (step.kind) {
    case "request_turn": {
      const request = { kind: step.kindOf, cause: step.cause, prompt: step.prompt, model: null, resume: "previous", move: step.move } as const;
      const result = await deps.db.transaction((tx) => requestTurn(tx, p, request, deps.maxRunning));
      deps.log("reactor requested a turn", { job: p.job.id, cause: causeKey(step.cause), result: result.kind, ...(result.kind === "requested" ? { turn: result.turn, resume: result.resume !== null } : {}) });
      return reads;
    }
    case "dispatch_turn": {
      const { runId } = await dispatchTurn(deps.db, deps.tasks, step.turn);
      deps.log("reactor dispatched a turn", { job: p.job.id, turn: step.turn, runId });
      await deps.crash("after-dispatch");
      return reads;
    }
    case "check_run": {
      const status = await deps.tasks.status(step.runId);
      deps.log("reactor read a silent turn's run", { job: p.job.id, runId: step.runId, status });
      return { ...reads, runs: new Map([...reads.runs, [step.runId, status]]) };
    }
    case "revive_turn": {
      const revived = await reviveTurn(deps.db, deps.tasks, step.turn);
      deps.log("reactor revived a turn", { job: p.job.id, turn: step.turn, revived });
      return revived === "alive" ? { ...reads, runs: new Map([...reads.runs, [step.runId, "unknown"]]) } : reads;
    }
    case "end_lost_turn":
      await endLostTurn(deps.db, step.turn, { settleMs: deps.llmSettleMs });
      deps.log("reactor failed a turn whose last generation was lost", { job: p.job.id, turn: step.turn });
      await kickWaitingJobs(deps.db, deps.tasks, deps.maxRunning, step.turn);
      return reads;
    case "dispatch_pr": {
      const dispatched = await dispatchFirstPr(deps.db, deps.tasks, step.turn);
      deps.log("reactor checked a done turn's PR dispatch", { job: p.job.id, turn: step.turn, dispatched });
      return { ...reads, checkedPrDispatch: new Set([...reads.checkedPrDispatch, step.turn]) };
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

import { nextTurnStep, TURN_DEADLINE_MS, turnCost, type TurnId, type TurnOutcome, turnPrompt, type TurnProgress, type TurnStep } from "@factory/core";
import { loadTurnProgress, recordTurnFact } from "@factory/db";
import { driverHost, type TurnInputFields } from "@factory/driver/host";
import { statusOf } from "@factory/sandbox";
import type { TurnDeps } from "./deps";
import { attachSandbox, prepareWorkspace } from "./ensure-sandbox";
import { type StreamEnd, streamTurn } from "./stream-turn";

export interface TurnResult {
  turnId: TurnId;
  outcome: TurnOutcome;
}

/**
 * Loads the turn's facts, does the one step they call for, and repeats until the turn is
 * finished. A retry, a revived run and a zombie all run this same loop over the same facts.
 */
export async function runTurn(deps: TurnDeps, turnId: TurnId, runId: string): Promise<TurnResult> {
  for (;;) {
    const progress = await loadTurnProgress(deps.db, turnId);
    const step = nextTurnStep(progress);
    if (step.kind === "finished") return { turnId, outcome: step.outcome };
    deps.log("turn step", { turn: turnId, run: runId, step: step.kind, head: progress.turn.ingestedSeq, attemptVersion: progress.attemptVersion });
    try {
      await performTurnStep(deps, progress, step, runId);
    } catch (error) {
      const status = statusOf(error);
      if ((step.kind !== "prepare_workspace" && step.kind !== "start_turn") || (status !== 404 && status !== 410)) throw error;
      deps.log("the sandbox is gone", { turn: turnId, step: step.kind, status });
      await endTurn(deps, turnId, "failed_sandbox");
    }
  }
}

/** Derived from facts only, so every retry uploads the same bytes. */
const inputOf = (p: TurnProgress, cwd: string): TurnInputFields => ({
  turn_id: p.turn.id,
  input_id: p.turn.id,
  prompt: turnPrompt(p.turn.kind, p.turn.prompt),
  resume: null,
  cwd,
  model: p.turn.model,
});

const STREAM_OUTCOMES: { readonly [K in Exclude<StreamEnd["kind"], "finished">]: TurnOutcome } = {
  lost: "failed_lost",
  not_started: "failed_start",
  protocol_mismatch: "failed_protocol",
  protocol_error: "failed_protocol",
  sandbox_gone: "failed_sandbox",
  hard_deadline: "stopped_deadline",
};

async function performTurnStep(deps: TurnDeps, p: TurnProgress, step: Exclude<TurnStep, { kind: "finished" }>, runId: string): Promise<void> {
  const { db, crash } = deps;
  switch (step.kind) {
    case "reserve_sandbox":
      if ((await recordTurnFact(db, p, { kind: "sandbox_reserved", name: step.name })) === "recorded") await crash("after-reserve");
      return;
    case "attach_sandbox": {
      const attached = await attachSandbox(deps, p, step.name);
      if (attached.kind === "no_snapshot") {
        deps.log("no base snapshot; run buildBaseSnapshot", { turn: p.turn.id, provisionHash: deps.provisionHash, groupId: deps.groupId });
        return endTurn(deps, p.turn.id, "failed_start");
      }
      await crash("after-attach");
      return;
    }
    case "prepare_workspace": {
      const { path, baseSha } = await prepareWorkspace(deps, p, step.sandboxId);
      await crash("after-prepare");
      await recordTurnFact(db, p, { kind: "workspace_prepared", path, baseSha, mode: "scratch" });
      return;
    }
    case "start_turn": {
      const workspace = p.workspace;
      if (!workspace) throw new Error(`turn ${p.turn.id} is starting without a workspace`);
      await driverHost(deps.sandboxes, step.sandboxId, deps.driver).putInput(p.turn.id, inputOf(p, workspace.path));
      await crash("after-input");
      const deadline = new Date(deps.clock().getTime() + TURN_DEADLINE_MS);
      if ((await recordTurnFact(db, p, { kind: "turn_started", runId, sandboxId: step.sandboxId, deadline })) === "recorded") await crash("after-turn-started");
      return;
    }
    case "follow": {
      const end = await streamTurn(deps, p, step);
      if (end.kind === "finished") return;
      deps.log("the turn ended in the sandbox", { turn: p.turn.id, end });
      if (end.kind === "lost" || end.kind === "hard_deadline") await driverHost(deps.sandboxes, step.sandboxId, deps.driver).reap(p.turn.id);
      return endTurn(deps, p.turn.id, STREAM_OUTCOMES[end.kind]);
    }
    case "end_turn":
      await crash("after-finished-ingested");
      if ((await recordTurnFact(db, p, ended(p, step.outcome))) === "recorded") await crash("after-turn-ended");
      return;
    case "dispatch_pr": {
      const input = { job: p.job.id, attempt: p.attempt, turn_id: p.turn.id, request_seq: step.requestSeq };
      const { runId: prRun } = await deps.tasks.start("openPr", [input], `openPr:${p.turn.id}`);
      await crash("after-pr-start");
      await recordTurnFact(db, p, { kind: "pr_dispatched", requestSeq: step.requestSeq, runId: prRun });
      return;
    }
  }
}

const ended = (p: TurnProgress, outcome: TurnOutcome) =>
  ({ kind: "turn_ended", outcome, lastSeq: p.turn.ingestedSeq, costUsd: turnCost(p.turn.priorSessionCostUsd, p.turn.sessionCostUsd) }) as const;

/**
 * Ends a turn for a reason the log can't show. It reloads first: the stream may have stored
 * driver.finished meanwhile, or another run may have ended the turn, and then the loop decides.
 */
async function endTurn(deps: TurnDeps, turn: TurnId, outcome: TurnOutcome): Promise<void> {
  const fresh = await loadTurnProgress(deps.db, turn);
  if (fresh.turn.life.phase === "ended" || fresh.turn.finished) return;
  await recordTurnFact(deps.db, fresh, ended(fresh, outcome));
}

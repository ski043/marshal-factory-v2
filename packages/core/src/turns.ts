import { z } from "zod";
import type { AttemptNumber, JobId, RepoFullName, SandboxId, TurnId } from "./ids";

export const TURN_KINDS = ["start", "answer", "steer", "ci_fix", "conflict", "changes", "nudge", "handback"] as const;
export const TurnKind = z.enum(TURN_KINDS);
export type TurnKind = z.infer<typeof TurnKind>;

export const TURN_STATES = ["pending", "running", "done", "cancelled", "failed"] as const;
export const TurnState = z.enum(TURN_STATES);
export type TurnState = z.infer<typeof TurnState>;

export const TURN_TRANSITIONS: { readonly [From in TurnState]: readonly TurnState[] } = {
  pending: ["running", "cancelled", "failed"],
  running: ["done", "cancelled", "failed"],
  done: [],
  cancelled: [],
  failed: [],
};

export const canTurnTransition = (from: TurnState, to: TurnState) => TURN_TRANSITIONS[from].includes(to);

export const isTerminalTurn = (state: TurnState) => TURN_TRANSITIONS[state].length === 0;

export const StopReason = z.enum(["end_turn", "cancelled", "max_tokens", "max_turn_requests", "refusal", "stopped", "agent_exited", "error"]);
export type StopReason = z.infer<typeof StopReason>;

export const TurnOutcome = z.enum(["done", "cancelled", "failed_agent", "failed_lost", "failed_start", "failed_protocol", "failed_sandbox", "stopped_deadline"]);
export type TurnOutcome = z.infer<typeof TurnOutcome>;

export const OUTCOMES = {
  done: { state: "done", failsJob: false },
  cancelled: { state: "cancelled", failsJob: false },
  failed_agent: { state: "failed", failsJob: true },
  failed_lost: { state: "failed", failsJob: true },
  failed_start: { state: "failed", failsJob: true },
  failed_protocol: { state: "failed", failsJob: true },
  failed_sandbox: { state: "failed", failsJob: true },
  stopped_deadline: { state: "failed", failsJob: true },
} as const satisfies { [O in TurnOutcome]: { state: "done" | "cancelled" | "failed"; failsJob: boolean } };

export const DEADLINE_CONTROL_ID = "deadline";

export function outcomeOf(finished: { stop: StopReason; stoppedBy: string | null }): TurnOutcome {
  switch (finished.stop) {
    case "end_turn":
      return "done";
    case "cancelled":
      return "cancelled";
    case "stopped":
      return finished.stoppedBy === DEADLINE_CONTROL_ID ? "stopped_deadline" : "cancelled";
    case "max_tokens":
    case "max_turn_requests":
    case "refusal":
    case "agent_exited":
    case "error":
      return "failed_agent";
  }
}

/** A cumulative cost that went down means a new session. */
export function turnCost(prior: number | null, final: number | null): number | null {
  if (final === null) return null;
  if (prior === null || final < prior) return final;
  return Math.round((final - prior) * 1e9) / 1e9;
}

export const TURN_DEADLINE_MS = 3 * 3_600_000;
/** How long past the deadline a driver that ignores the stop is given before it is reaped. */
export const HARD_DEADLINE_GRACE_MS = 2 * 60_000;

export type SandboxSlot = { state: "none"; name: string } | { state: "reserved"; name: string } | { state: "attached"; name: string; sandboxId: SandboxId };

export type TurnLife = { phase: "pending" } | { phase: "running"; deadline: Date } | { phase: "ended"; outcome: TurnOutcome };

export const turnStateOf = (life: TurnLife): TurnState => (life.phase === "ended" ? OUTCOMES[life.outcome].state : life.phase);

/** Everything runTurn decides from, folded from attempt:<job>#<n> and turn:<id>. */
export interface TurnProgress {
  job: { id: JobId; key: string; repo: RepoFullName };
  attempt: AttemptNumber;
  /** The attempt stream's head: the expectedVersion of the next fact. */
  attemptVersion: number;
  sandbox: SandboxSlot;
  workspace: { path: string; baseSha: string } | null;
  turn: {
    id: TurnId;
    n: number;
    kind: TurnKind;
    prompt: string;
    model: string | null;
    life: TurnLife;
    /** The turn stream's head. */
    ingestedSeq: number;
    finished: { stop: StopReason; stoppedBy: string | null } | null;
    sessionCostUsd: number | null;
    priorSessionCostUsd: number | null;
    prRequestSeq: number | null;
    prDispatched: boolean;
  };
}

export type TurnStep =
  | { kind: "reserve_sandbox"; name: string }
  | { kind: "attach_sandbox"; name: string }
  | { kind: "prepare_workspace"; sandboxId: SandboxId }
  | { kind: "start_turn"; sandboxId: SandboxId }
  | { kind: "follow"; sandboxId: SandboxId; after: number; deadline: Date }
  | { kind: "end_turn"; outcome: TurnOutcome }
  | { kind: "dispatch_pr"; requestSeq: number | null }
  | { kind: "finished"; outcome: TurnOutcome };

/** Pure and total: the same progress always yields the same step, which is what makes every retry converge. */
export function nextTurnStep(p: TurnProgress): TurnStep {
  const { turn, sandbox } = p;
  if (turn.life.phase === "ended") {
    const { outcome } = turn.life;
    return outcome === "done" && !turn.prDispatched ? { kind: "dispatch_pr", requestSeq: turn.prRequestSeq } : { kind: "finished", outcome };
  }
  if (turn.finished) return { kind: "end_turn", outcome: outcomeOf(turn.finished) };
  if (sandbox.state === "none") return { kind: "reserve_sandbox", name: sandbox.name };
  if (sandbox.state === "reserved") return { kind: "attach_sandbox", name: sandbox.name };
  if (!p.workspace) return { kind: "prepare_workspace", sandboxId: sandbox.sandboxId };
  if (turn.life.phase === "pending") return { kind: "start_turn", sandboxId: sandbox.sandboxId };
  return { kind: "follow", sandboxId: sandbox.sandboxId, after: turn.ingestedSeq, deadline: turn.life.deadline };
}

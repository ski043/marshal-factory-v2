import { z } from "zod";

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

/** Why the driver's turn ended: ACP's stop reasons plus the driver's own. */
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

/**
 * The turn's own cost from the session's cumulative cost before and after it. Null when no cost was
 * ever reported. A cumulative cost that went down means a new session, so the final value is the turn's.
 */
export function turnCost(prior: number | null, final: number | null): number | null {
  if (final === null) return null;
  if (prior === null || final < prior) return final;
  return Math.round((final - prior) * 1e9) / 1e9;
}

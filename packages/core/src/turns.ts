import { z } from "zod";

export const TURN_KINDS = ["start", "answer", "steer", "ci_fix", "conflict", "changes", "nudge", "handback"] as const;
export const TurnKind = z.enum(TURN_KINDS);
export type TurnKind = z.infer<typeof TurnKind>;

export const TURN_STATES = ["pending", "running", "done", "cancelled", "failed"] as const;
export const TurnState = z.enum(TURN_STATES);
export type TurnState = z.infer<typeof TurnState>;

/** The states a turn may move to from each state. A turn can fail or be cancelled before it starts running. */
export const TURN_TRANSITIONS: { readonly [From in TurnState]: readonly TurnState[] } = {
  pending: ["running", "cancelled", "failed"],
  running: ["done", "cancelled", "failed"],
  done: [],
  cancelled: [],
  failed: [],
};

export const canTurnTransition = (from: TurnState, to: TurnState) => TURN_TRANSITIONS[from].includes(to);

export const isTerminalTurn = (state: TurnState) => TURN_TRANSITIONS[state].length === 0;

import type { JobId, RepoFullName } from "./ids";
import { type Stage, STAGES } from "./stages";
import { OUTCOMES, type TurnKind, type TurnOutcome, type TurnState } from "./turns";

/** One column per stage, in stage order. */
export const BOARD_COLUMNS: readonly Stage[] = STAGES;

/** A job's row as `listBoard` reads it: the job, its cost over every turn, and the latest turn of its current attempt. */
export interface BoardRow {
  id: JobId;
  key: string;
  title: string;
  repo: RepoFullName;
  stage: Stage;
  stageAt: Date;
  attempt: number;
  costUsd: number | null;
  pr: { number: number; url: string } | null;
  turn: { kind: TurnKind; state: TurnState; outcome: TurnOutcome | null; since: Date } | null;
}

/** Phase 1 states only; later PRs add their kinds. */
export type Attention = { kind: "failed"; outcome: TurnOutcome };

export interface BoardCard extends Omit<BoardRow, "turn"> {
  live: { kind: TurnKind; state: "pending" | "running"; since: Date } | null;
  attention: Attention | null;
}

/** Pure, from the row. Computed at read time, never stored, so it cannot drift from the facts. */
export function attentionOf(row: BoardRow): Attention | null {
  const outcome = row.turn?.outcome;
  if (row.stage === "failed" && outcome && OUTCOMES[outcome].state !== "done") return { kind: "failed", outcome };
  return null;
}

export function boardCard({ turn, ...row }: BoardRow): BoardCard {
  const live = turn && (turn.state === "pending" || turn.state === "running") ? { kind: turn.kind, state: turn.state, since: turn.since } : null;
  return { ...row, live, attention: attentionOf({ ...row, turn }) };
}

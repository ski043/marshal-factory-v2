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
  prFailure: string | null;
  question: string | null;
  stopRequested: boolean;
}

export type Attention =
  | { kind: "stopping" }
  | { kind: "failed"; outcome: TurnOutcome }
  | { kind: "question"; text: string }
  | { kind: "pr_failed"; reason: string }
  | { kind: "slot" }
  | { kind: "interrupted" };

export interface BoardCard extends Omit<BoardRow, "turn" | "prFailure" | "question" | "stopRequested"> {
  live: { kind: TurnKind; state: "pending" | "running"; since: Date } | null;
  attention: Attention | null;
}

/** Pure, from the row. Computed at read time, never stored, so it cannot drift from the facts. */
export function attentionOf(row: BoardRow): Attention | null {
  const outcome = row.turn?.outcome;
  const terminal = row.stage === "failed" || row.stage === "merged";
  if (row.stopRequested && !terminal) return { kind: "stopping" };
  if (row.stage === "failed" && outcome && OUTCOMES[outcome].state !== "done") return { kind: "failed", outcome };
  if (row.stage === "waiting" && row.question) return { kind: "question", text: row.question };
  if (row.stage === "waiting" && row.prFailure) return { kind: "pr_failed", reason: row.prFailure };
  if (row.stage === "queued" && !row.turn) return { kind: "slot" };
  if (outcome === "interrupted" && !terminal) return { kind: "interrupted" };
  return null;
}

export function boardCard({ turn, prFailure, question, stopRequested, ...row }: BoardRow): BoardCard {
  const live = turn && (turn.state === "pending" || turn.state === "running") ? { kind: turn.kind, state: turn.state, since: turn.since } : null;
  return { ...row, live, attention: attentionOf({ ...row, turn, prFailure, question, stopRequested }) };
}

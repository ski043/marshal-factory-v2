import type { JobId, RepoFullName } from "./ids";
import { ciGaveUp, CONFLICT_GAVE_UP, JOB_LIMITS, pendingReviewOf, REVIEW_GAVE_UP } from "./job-steps";
import { type ChecksAtHead, missingPermissionText, type PrSnapshot, type Readable } from "./pr-view";
import { type Stage, STAGES, type StoredCause } from "./stages";
import { OUTCOMES, type TurnCause, type TurnKind, type TurnOutcome, type TurnState } from "./turns";

/** One column per stage, in stage order. */
export const BOARD_COLUMNS: readonly Stage[] = STAGES;

export interface LoopRounds {
  ciFix: number;
  conflict: number;
  review: number;
}

export const NO_ROUNDS: LoopRounds = { ciFix: 0, conflict: 0, review: 0 };

/** A job's row as `listBoard` reads it: the job, its cost over every turn, and the latest turn of its current attempt. */
export interface BoardRow {
  id: JobId;
  key: string;
  title: string;
  repo: RepoFullName;
  stage: Stage;
  stageAt: Date;
  stageCause: StoredCause | null;
  attempt: number;
  costUsd: number | null;
  pr: { number: number; url: string } | null;
  turn: { kind: TurnKind; state: TurnState; outcome: TurnOutcome | null; since: Date } | null;
  prFailure: string | null;
  question: string | null;
  stopRequested: boolean;
  observed: { state: "open" | "closed" | "merged"; checks: Readable<ChecksAtHead>; headOwned: boolean; mergeable: "mergeable" | "conflicting" | "unknown" } | null;
  rounds: LoopRounds;
  /** The latest observation's reviews and the attempt's review-caused turns, so the board applies the reactor's review rule. */
  reviews: PrSnapshot["reviews"];
  reviewTurns: { cause: TurnCause; requestedAt: Date }[];
}

export type Attention =
  | { kind: "stopping" }
  | { kind: "failed"; outcome: TurnOutcome }
  | { kind: "question"; text: string }
  | { kind: "pr_failed"; reason: string }
  | { kind: "slot" }
  | { kind: "interrupted" }
  | { kind: "closed" }
  | { kind: "handover"; reason: string };

export type CardCi = { state: "running" } | { state: "passed" } | { state: "failed"; names: string[] } | { state: "none" };

export interface BoardCard extends Omit<BoardRow, "turn" | "prFailure" | "question" | "stopRequested" | "observed" | "stageCause" | "rounds" | "reviews" | "reviewTurns"> {
  live: { kind: TurnKind; state: "pending" | "running"; since: Date } | null;
  attention: Attention | null;
  ci: CardCi | null;
}

export const FOREIGN_HEAD = "The branch has commits the factory did not make.";

export function ciOf(row: Pick<BoardRow, "stage" | "observed">): CardCi | null {
  const checks = row.observed?.state === "open" && row.stage !== "failed" && row.stage !== "merged" ? row.observed.checks : null;
  if (checks?.kind !== "read") return null;
  switch (checks.value.kind) {
    case "pending":
      return { state: "running" };
    case "success":
      return { state: "passed" };
    case "failure":
      return { state: "failed", names: checks.value.failed.map((f) => f.name) };
    case "none":
      return { state: "none" };
  }
}

/** Pure, from the row. Computed at read time, never stored, so it cannot drift from the facts. */
export function attentionOf(row: BoardRow, spendCapUsd: number = JOB_LIMITS.jobSpendUsd): Attention | null {
  const outcome = row.turn?.outcome;
  const terminal = row.stage === "failed" || row.stage === "merged";
  if (row.stopRequested && !terminal) return { kind: "stopping" };
  if (row.stage === "failed" && row.stageCause === "closed") return { kind: "closed" };
  if (row.stage === "failed" && outcome && OUTCOMES[outcome].state !== "done") return { kind: "failed", outcome };
  if (row.stage === "waiting" && row.question) return { kind: "question", text: row.question };
  if (row.stage === "waiting" && row.prFailure) return { kind: "pr_failed", reason: row.prFailure };
  if (row.stage === "queued" && !row.turn) return { kind: "slot" };
  if (outcome === "interrupted" && !terminal) return { kind: "interrupted" };
  const observed = row.stage === "pr" && row.observed?.state === "open" ? row.observed : null;
  if (observed?.checks.kind === "missing_permission") return { kind: "handover", reason: missingPermissionText(observed.checks) };
  if (observed && !observed.headOwned) return { kind: "handover", reason: FOREIGN_HEAD };
  if (observed?.mergeable === "conflicting" && row.rounds.conflict >= JOB_LIMITS.conflictRounds) return { kind: "handover", reason: CONFLICT_GAVE_UP };
  const failing = observed?.checks.kind === "read" && observed.checks.value.kind === "failure" ? observed.checks.value.failed.map((f) => f.name) : null;
  if (failing && (row.costUsd ?? 0) >= spendCapUsd) return { kind: "handover", reason: `This job has spent its $${spendCapUsd} cap, so CI fixes stopped.` };
  if (failing && row.rounds.ciFix >= JOB_LIMITS.ciFixRounds) return { kind: "handover", reason: ciGaveUp(failing) };
  if (observed && row.rounds.review >= JOB_LIMITS.reviewRounds && pendingReviewOf(row.reviews, row.reviewTurns)) return { kind: "handover", reason: REVIEW_GAVE_UP };
  return null;
}

export function boardCard(full: BoardRow, spendCapUsd: number = JOB_LIMITS.jobSpendUsd): BoardCard {
  const { turn, prFailure: _f, question: _q, stopRequested: _s, observed: _o, stageCause: _c, rounds: _r, reviews: _v, reviewTurns: _t, ...row } = full;
  const live = turn && (turn.state === "pending" || turn.state === "running") ? { kind: turn.kind, state: turn.state, since: turn.since } : null;
  return { ...row, live, attention: attentionOf(full, spendCapUsd), ci: ciOf(full) };
}

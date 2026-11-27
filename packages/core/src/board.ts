import type { JobId, RepoFullName } from "./ids";
import type { DecisionOutcome } from "./merge-decision";
import type { ChecksAtHead, Readable } from "./pr-view";
import { type Stage, STAGES, type StoredCause } from "./stages";
import { OUTCOMES, type TurnKind, type TurnOutcome, type TurnState } from "./turns";

/** One column per stage, in stage order. */
export const BOARD_COLUMNS: readonly Stage[] = STAGES;

export interface LoopRounds {
  ciFix: number;
  conflict: number;
  review: number;
}

export const NO_ROUNDS: LoopRounds = { ciFix: 0, conflict: 0, review: 0 };

/** The attempt's latest merge.decided as the jobs projection keeps it. */
export interface DecisionRow {
  headSha: string;
  outcome: DecisionOutcome;
  blockers: string[];
  reasons: string[];
}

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
  decision: DecisionRow | null;
  /** The merge effect open for the attempt, or the one an open approval will start. */
  merging: string | null;
}

export type Attention =
  | { kind: "stopping" }
  | { kind: "failed"; outcome: TurnOutcome }
  | { kind: "question"; text: string }
  | { kind: "pr_failed"; reason: string }
  | { kind: "slot" }
  | { kind: "interrupted" }
  | { kind: "closed" }
  | { kind: "merging" }
  | { kind: "would_merge" }
  | { kind: "handover"; reason: string };

export type CardCi = { state: "running" } | { state: "passed" } | { state: "failed"; names: string[] } | { state: "none" };

export interface BoardCard extends Omit<BoardRow, "turn" | "prFailure" | "question" | "stopRequested" | "observed" | "stageCause" | "decision" | "merging"> {
  live: { kind: TurnKind; state: "pending" | "running"; since: Date } | null;
  attention: Attention | null;
  ci: CardCi | null;
}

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

export interface MergeOffer {
  stage: Stage;
  stopRequested: boolean;
  prState: "open" | "closed" | "merged" | null;
  decision: Pick<DecisionRow, "headSha" | "blockers"> | null;
  merging: string | null;
}

/**
 * What the job page may offer (contract §10.4). Merge needs a decision at the PR's head with no fact blockers, and no approval
 * or merge effect open for it; recordIntent checks the same under the row lock, so the page never offers what it would refuse.
 */
export function jobActions(s: MergeOffer): { merge: { headSha: string } | null } {
  const offered = s.stage === "pr" && !s.stopRequested && s.prState === "open" && s.decision !== null && s.decision.blockers.length === 0 && s.merging === null;
  return { merge: offered && s.decision ? { headSha: s.decision.headSha } : null };
}

/** Pure, from the row. Computed at read time from the recorded decision, so the board never derives a handover of its own. */
export function attentionOf(row: BoardRow): Attention | null {
  const outcome = row.turn?.outcome;
  const terminal = row.stage === "failed" || row.stage === "merged";
  if (row.stopRequested && !terminal) return { kind: "stopping" };
  if (row.stage === "failed" && row.stageCause === "closed") return { kind: "closed" };
  if (row.stage === "failed" && outcome && OUTCOMES[outcome].state !== "done") return { kind: "failed", outcome };
  if (row.stage === "waiting" && row.question) return { kind: "question", text: row.question };
  if (row.stage === "waiting" && row.prFailure) return { kind: "pr_failed", reason: row.prFailure };
  if (row.stage === "queued" && !row.turn) return { kind: "slot" };
  if (outcome === "interrupted" && !terminal) return { kind: "interrupted" };
  if (row.stage !== "pr" || row.observed?.state !== "open") return null;
  if (row.merging) return { kind: "merging" };
  const decision = row.decision;
  if (decision?.outcome === "would_merge") return { kind: "would_merge" };
  const reason = decision?.outcome === "handover" ? (decision.blockers[0] ?? decision.reasons[0]) : undefined;
  return reason ? { kind: "handover", reason } : null;
}

export function boardCard(full: BoardRow): BoardCard {
  const { turn, prFailure: _f, question: _q, stopRequested: _s, observed: _o, stageCause: _c, decision: _d, merging: _m, ...row } = full;
  const live = turn && (turn.state === "pending" || turn.state === "running") ? { kind: turn.kind, state: turn.state, since: turn.since } : null;
  return { ...row, live, attention: attentionOf(full), ci: ciOf(full) };
}

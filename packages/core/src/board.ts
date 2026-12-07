import { type Action, type ActorId, can, type Principal, type Role } from "./actors";
import type { CommandsView } from "./commands";
import { type EvidenceLine, evidenceLine, type EvidenceSummary } from "./evidence";
import type { HarnessId } from "./harness";
import type { JobId, RepoFullName, TurnId } from "./ids";
import { type ItemKey, dismissibleItemOf } from "./inbox";
import { STEER_STAGES } from "./job-steps";
import type { DecisionOutcome } from "./merge-decision";
import type { ChecksAtHead, Readable } from "./pr-view";
import type { Question } from "./questions";
import { MAX_ATTEMPTS, type RetryRow } from "./retry";
import { type Stage, STAGES, type StoredCause } from "./stages";
import { OUTCOMES, type TurnKind, type TurnOutcome, type TurnState } from "./turns";
import { type WatchEnd, watchUntil } from "./watch";

/** One column per stage, in stage order. */
export const BOARD_COLUMNS: readonly Stage[] = STAGES;

export interface LoopRounds {
  ciFix: number;
  conflict: number;
  review: number;
}

export const NO_ROUNDS: LoopRounds = { ciFix: 0, conflict: 0, review: 0 };

export interface DecisionRow {
  headSha: string;
  outcome: DecisionOutcome;
  blockers: string[];
  reasons: string[];
}

/** The factory's own merge and its watch, from the merges projection. `state` is null while watched. */
export interface WatchRow {
  at: Date;
  /** "reverting" once a revert effect started, "retrying" once the owner pressed Retry revert, until the watch ends. */
  state: WatchEnd | "reverting" | "retrying" | null;
  detail: string | null;
  revertNumber: number | null;
  retried: boolean;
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
  stageEventId: string | null;
  attempt: number;
  harness: HarnessId;
  costUsd: number | null;
  pr: { number: number; url: string } | null;
  turn: { id: TurnId; kind: TurnKind; state: TurnState; outcome: TurnOutcome | null; since: Date } | null;
  prFailure: string | null;
  question: CardQuestion | null;
  stopRequested: boolean;
  /** jobs.pr_state as stored. `observed` is null until a read also stored the checks. */
  prState: "open" | "closed" | "merged" | null;
  observed: { state: "open" | "closed" | "merged"; checks: Readable<ChecksAtHead>; headOwned: boolean; mergeable: "mergeable" | "conflicting" | "unknown" } | null;
  decision: DecisionRow | null;
  merging: string | null;
  watch: WatchRow | null;
  retry: RetryRow | null;
  dismissedItem: ItemKey | null;
  driver: { by: ActorId; since: Date; activeAt: Date } | null;
  turns: number;
  commands: CommandsView;
  sandboxLive: boolean;
  prPushing: boolean;
  /** The current attempt's failed setup, from its workspace.set_up fact. */
  setupFailure: SetupFailure | null;
  /** jobs.evidence: the attempt's latest checks.finished, and jobs.pr_head to hold it against. */
  evidence: EvidenceSummary | null;
  prHead: string | null;
}

export interface SetupFailure {
  step: string;
  exitCode: number | null;
}

export type CardQuestion = Pick<Question, "id" | "text" | "options">;

export type Attention =
  | { kind: "stopping" }
  | { kind: "failed"; outcome: TurnOutcome; setup: SetupFailure | null }
  | ({ kind: "question" } & CardQuestion)
  | { kind: "pr_failed"; reason: string; turn: TurnId }
  | { kind: "slot" }
  | { kind: "interrupted"; turn: TurnId }
  | { kind: "closed" }
  | { kind: "merging" }
  | { kind: "would_merge"; headSha: string }
  | { kind: "handover"; reason: string; headSha: string }
  | { kind: "watching"; until: Date }
  | { kind: "reverting" }
  | { kind: "reverted"; number: number }
  | { kind: "revert_failed"; reason: string; retried: boolean }
  | { kind: "red_preexisting" }
  | { kind: "taken_over"; by: ActorId; since: Date; activeAt: Date };

export type CardCi = { state: "running" } | { state: "passed" } | { state: "failed"; names: string[] } | { state: "none" };

export interface BoardCard extends Omit<BoardRow, "turn" | "prFailure" | "question" | "stopRequested" | "prState" | "observed" | "decision" | "merging" | "watch" | "retry" | "turns" | "commands" | "sandboxLive" | "prPushing" | "setupFailure" | "evidence" | "prHead"> {
  live: { kind: TurnKind; state: "pending" | "running"; since: Date } | null;
  attention: Attention | null;
  ci: CardCi | null;
  /** The recipe's checks the factory ran, as evidenceLine words them. */
  evidence: EvidenceLine | null;
  acts: ActionState;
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

/** What jobActions reads. The card, the job page's view and recordIntent's loadBoardRow each build one. */
export interface ActionState {
  stage: Stage;
  attempt: number;
  stopRequested: boolean;
  prState: "open" | "closed" | "merged" | null;
  decision: Pick<DecisionRow, "headSha" | "blockers"> | null;
  merging: string | null;
  watch: Pick<WatchRow, "state" | "retried"> | null;
  retryOpen: boolean;
  dismissible: ItemKey | null;
  turns: number;
  live: boolean;
  pushing: boolean;
  question: boolean;
  driver: ActorId | null;
  commandOpen: boolean;
  commandsUnpushed: number;
  sandbox: "attached" | "kept" | "none";
}

export const ACTION_REFUSALS = [
  "role",
  "terminal",
  "not_started",
  "stopping",
  "merging",
  "held_by",
  "not_driver",
  "not_held",
  "command_open",
  "turn_live",
  "no_sandbox",
  "not_offered",
  "not_failed",
  "too_many_attempts",
  "retry_open",
  "no_control",
] as const;
export type ActionRefusal = (typeof ACTION_REFUSALS)[number];

export interface No<R extends ActionRefusal = ActionRefusal> {
  no: R;
  by?: ActorId;
}

export interface JobActions {
  takeOver: true | "force" | No<"role" | "terminal" | "stopping" | "merging" | "not_started" | "held_by">;
  handBack: true | "force" | No<"role" | "not_held" | "command_open" | "not_driver">;
  steer: true | No<"role" | "stopping" | "held_by" | "no_control">;
  interrupt: true | No<"role" | "stopping" | "held_by" | "no_control">;
  stop: true | No<"role" | "stopping" | "no_control">;
  answer: true | No<"role" | "held_by" | "not_offered">;
  merge: { headSha: string } | No<"role" | "stopping" | "held_by" | "merging" | "not_offered">;
  retryRevert: true | No<"role" | "not_offered">;
  retryPr: true | No<"role" | "held_by">;
  retryJob: true | No<"role" | "not_failed" | "too_many_attempts" | "retry_open">;
  dismiss: ItemKey | No<"role" | "not_offered">;
  runCommand: true | No<"role" | "terminal" | "not_held" | "held_by" | "stopping" | "turn_live" | "command_open" | "no_sandbox">;
}

const gated = <T, R extends ActionRefusal>(role: Role, action: Action, answer: () => T | No<R>): T | No<R | "role"> => (can(role, action) ? answer() : { no: "role" });

type Me = Pick<Principal, "actor" | "role">;

const heldBy = (s: ActionState, me: Me): No<"held_by"> | null => (s.driver !== null && s.driver !== me.actor ? { no: "held_by", by: s.driver } : null);

const isTerminal = (s: ActionState) => s.stage === "failed" || s.stage === "merged";

function mergeAnswer(s: ActionState, me: Me): { headSha: string } | No<"stopping" | "held_by" | "merging" | "not_offered"> {
  if (s.stage !== "pr") return { no: "not_offered" };
  if (s.stopRequested) return { no: "stopping" };
  const held = heldBy(s, me);
  if (held) return held;
  if (s.merging !== null) return { no: "merging" };
  const offered = s.prState === "open" && s.decision !== null && s.decision.blockers.length === 0;
  return offered && s.decision ? { headSha: s.decision.headSha } : { no: "not_offered" };
}

function retryJobAnswer(s: ActionState): true | No<"not_failed" | "too_many_attempts" | "retry_open"> {
  if (s.stage !== "failed") return { no: "not_failed" };
  if (s.attempt >= MAX_ATTEMPTS) return { no: "too_many_attempts" };
  return s.retryOpen ? { no: "retry_open" } : true;
}

function takeOverAnswer(s: ActionState, me: Me): true | "force" | No<"terminal" | "stopping" | "merging" | "not_started" | "held_by"> {
  if (s.driver === me.actor) return true;
  if (isTerminal(s)) return { no: "terminal" };
  if (s.stopRequested) return { no: "stopping" };
  if (s.merging !== null) return { no: "merging" };
  if (s.turns === 0) return { no: "not_started" };
  if (s.driver === null) return true;
  return can(me.role, "force_hand_back") ? "force" : { no: "held_by", by: s.driver };
}

function handBackAnswer(s: ActionState, me: Me): true | "force" | No<"not_held" | "command_open" | "not_driver"> {
  if (s.driver === null) return { no: "not_held" };
  if (s.commandOpen) return { no: "command_open" };
  if (s.driver === me.actor) return true;
  return can(me.role, "force_hand_back") ? "force" : { no: "not_driver", by: s.driver };
}

function controlAnswer(s: ActionState, me: Me, stages: ReadonlySet<Stage>): true | No<"stopping" | "held_by" | "no_control"> {
  if (s.stopRequested) return { no: "stopping" };
  return heldBy(s, me) ?? (stages.has(s.stage) ? true : { no: "no_control" });
}

const STOP_STAGES: ReadonlySet<Stage> = new Set([...STEER_STAGES, "waiting"]);

/** A failed job does not move, so its kept sandbox takes a command from anyone with the role, with no hold. */
function runCommandAnswer(s: ActionState, me: Me): true | No<"terminal" | "not_held" | "held_by" | "stopping" | "turn_live" | "command_open" | "no_sandbox"> {
  if (s.stage === "merged") return { no: "terminal" };
  if (s.stage !== "failed") {
    if (s.driver === null) return { no: "not_held" };
    const held = heldBy(s, me);
    if (held) return held;
    if (s.stopRequested) return { no: "stopping" };
  }
  if (s.live || s.pushing) return { no: "turn_live" };
  if (s.commandOpen) return { no: "command_open" };
  return s.sandbox === "none" ? { no: "no_sandbox" } : true;
}

/** The UI shows what this returns, and recordIntent refuses what it does not offer. */
export function jobActions(s: ActionState, me: Me): JobActions {
  return {
    takeOver: gated(me.role, "take_over", () => takeOverAnswer(s, me)),
    handBack: gated(me.role, "hand_back", () => handBackAnswer(s, me)),
    steer: gated(me.role, "steer", () => controlAnswer(s, me, STEER_STAGES)),
    interrupt: gated(me.role, "interrupt", () => controlAnswer(s, me, STEER_STAGES)),
    stop: gated(me.role, "stop", (): true | No<"stopping" | "no_control"> => (s.stopRequested ? { no: "stopping" } : STOP_STAGES.has(s.stage) ? true : { no: "no_control" })),
    answer: gated(me.role, "answer", (): true | No<"held_by" | "not_offered"> => (s.stage === "waiting" && s.question ? (heldBy(s, me) ?? true) : { no: "not_offered" })),
    merge: gated(me.role, "approve_merge", () => mergeAnswer(s, me)),
    retryRevert: gated(me.role, "retry_revert", (): true | No<"not_offered"> => (s.stage === "merged" && s.watch?.state === "revert_failed" && !s.watch.retried ? true : { no: "not_offered" })),
    retryPr: gated(me.role, "retry_pr", (): true | No<"held_by"> => heldBy(s, me) ?? true),
    retryJob: gated(me.role, "retry_job", () => retryJobAnswer(s)),
    dismiss: gated(me.role, "dismiss", (): ItemKey | No<"not_offered"> => s.dismissible ?? { no: "not_offered" }),
    runCommand: gated(me.role, "run_command", () => runCommandAnswer(s, me)),
  };
}

const actionStateOf = (row: BoardRow, dismissible: ItemKey | null): ActionState => ({
  stage: row.stage,
  attempt: row.attempt,
  stopRequested: row.stopRequested,
  prState: row.prState,
  decision: row.decision && { headSha: row.decision.headSha, blockers: row.decision.blockers },
  merging: row.merging,
  watch: row.watch && { state: row.watch.state, retried: row.watch.retried },
  retryOpen: row.retry !== null,
  dismissible,
  turns: row.turns,
  live: row.turn !== null && (row.turn.state === "pending" || row.turn.state === "running"),
  pushing: row.prPushing,
  question: row.question !== null,
  driver: row.driver?.by ?? null,
  commandOpen: row.commands.open !== null,
  commandsUnpushed: row.commands.unpushed.length,
  sandbox: row.sandboxLive ? (row.stage === "failed" ? "kept" : "attached") : "none",
});

function watchAttention(watch: WatchRow, now: Date): Attention | null {
  switch (watch.state) {
    case null: {
      const until = watchUntil(watch);
      return now < until ? { kind: "watching", until } : null;
    }
    case "reverting":
    case "retrying":
      return { kind: "reverting" };
    case "reverted":
      return watch.revertNumber ? { kind: "reverted", number: watch.revertNumber } : null;
    case "revert_failed":
      return { kind: "revert_failed", reason: watch.detail ?? "The revert failed.", retried: watch.retried };
    case "red_preexisting":
      return { kind: "red_preexisting" };
    case "green":
    case "expired":
      return null;
  }
}

export function attentionOf(row: BoardRow, now: Date): Attention | null {
  const outcome = row.turn?.outcome;
  const terminal = row.stage === "failed" || row.stage === "merged";
  if (row.stopRequested && !terminal) return { kind: "stopping" };
  if (row.stage === "failed" && row.stageCause === "closed") return { kind: "closed" };
  if (row.stage === "failed" && outcome && OUTCOMES[outcome].state !== "done") return { kind: "failed", outcome, setup: row.setupFailure };
  if (row.driver && !terminal) return { kind: "taken_over", ...row.driver };
  if (row.stage === "waiting" && row.question) return { kind: "question", ...row.question };
  if (row.stage === "waiting" && row.prFailure && row.turn) return { kind: "pr_failed", reason: row.prFailure, turn: row.turn.id };
  if (row.stage === "queued" && !row.turn) return { kind: "slot" };
  if (outcome === "interrupted" && row.turn && !terminal) return { kind: "interrupted", turn: row.turn.id };
  if (row.stage === "merged") return row.watch ? watchAttention(row.watch, now) : null;
  if (row.stage !== "pr" || row.observed?.state !== "open") return null;
  if (row.merging) return { kind: "merging" };
  const decision = row.decision;
  if (!decision) return null;
  if (decision.outcome === "would_merge") return { kind: "would_merge", headSha: decision.headSha };
  const reason = decision.outcome === "handover" ? (decision.blockers[0] ?? decision.reasons[0]) : undefined;
  return reason ? { kind: "handover", reason, headSha: decision.headSha } : null;
}

export function boardCard(full: BoardRow, now: Date = new Date()): BoardCard {
  const { turn, prFailure: _f, question: _q, stopRequested: _s, prState: _p, observed: _o, decision: _d, merging: _m, watch: _w, retry: _r, turns: _t, commands: _c, sandboxLive: _l, prPushing: _pp, setupFailure: _sf, evidence, prHead, ...row } = full;
  const live = turn && (turn.state === "pending" || turn.state === "running") ? { kind: turn.kind, state: turn.state, since: turn.since } : null;
  const card = { ...row, live, attention: attentionOf(full, now), ci: ciOf(full), evidence: evidenceLine(evidence, prHead, { expected: false }) };
  return { ...card, acts: actionStateOf(full, dismissibleItemOf(card, now)) };
}

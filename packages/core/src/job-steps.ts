import type { ControlId, ControlKind } from "./controls";
import type { AttemptNumber, JobId, RepoFullName, SandboxId, TurnId } from "./ids";
import { fingerprintOf, type PrObservation, type PrSnapshot } from "./pr-view";
import { factoryEventId, type Stage, type StoredCause } from "./stages";
import type { RunStatus } from "./dispatch";
import { composeTurnPrompt } from "./prompts";
import type { Answer, Question, QuestionId } from "./questions";
import type { SandboxSlot, TurnCause, TurnKind, TurnState } from "./turns";

export const JOB_LIMITS = {
  keptSandboxMs: 3 * 24 * 3_600_000,
  slotPollMs: 30_000,
  silentTurnMs: 2 * 60_000,
  turnGenerations: 5,
  pendingTurnPollMs: 2_000,
  stoppedTurnAbandonMs: 5 * 60_000,
  /** A PR the factory waits on CI or a fresh head for (contract §9.3). */
  busyPrPollMs: 60_000,
  /** A quiet PR: settled checks, a stopped or failed job's PR, or one at a stage that is not pr. */
  quietPrPollMs: 10 * 60_000,
  freshHeadMs: 15 * 60_000,
  /** How long a failed job's open PR is still polled for a human merge. */
  failedPrWatchMs: 30 * 24 * 3_600_000,
} as const;

/** GitHub answers mergeable: null while it computes: re-read the pull alone every 5 s, three times a run, then wait a minute. */
export const MERGEABILITY_POLL = { everyMs: 5_000, rereads: 3, thenMs: 60_000 } as const;

export interface TurnView {
  id: TurnId;
  n: number;
  state: TurnState;
  dispatch: { generation: number; runId: string } | null;
  requestedAt: Date;
  /** DB time of the turn's latest fact on its own stream or the attempt stream. */
  lastFactAt: Date;
  pr: "none" | "dispatched" | "opened" | "failed";
  prDispatchSeq: number | null;
  prRunId: string | null;
  cause: TurnCause;
  controls: readonly { id: string; receivedSeq: number }[];
  lastSteerPromptSeq: number | null;
}

export type ControlReason = "owner" | "pr_closed";

export interface ControlState {
  id: ControlId;
  kind: ControlKind;
  text: string | null;
  reason: ControlReason;
  requestedAt: Date;
  delivered: { turn: TurnId; at: Date } | null;
  settled: ControlSettle | null;
}

export type ControlSettle = "no_turn" | "superseded_by_stop" | "superseded_by_interrupt";

export interface PrRetry {
  requestId: string;
  turn: TurnId;
  seq: number;
}

/** The attempt's PR: pr.opened, the heads the attempt pushed, and the last pr.observed. */
export interface PrView {
  number: number;
  ownedHeads: ReadonlySet<string>;
  /** When each head was first seen: its push, its PR, or its first observation. NO_CI_GRACE counts from here. */
  headSeenAt: ReadonlyMap<string, Date>;
  observed: { fingerprint: string; state: PrSnapshot["state"] } | null;
}

export interface JobProgress {
  job: { id: JobId; repo: RepoFullName; task: string; branch: string; stage: Stage; stageAt: Date; stageCause: StoredCause | null; version: number };
  wake: { version: number };
  attempt: { n: AttemptNumber; version: number; sandbox: SandboxSlot; released: boolean; turns: readonly TurnView[] };
  live: TurnView | null;
  question: Question | null;
  intents: {
    prRetries: readonly PrRetry[];
    answers: ReadonlyMap<QuestionId, Answer>;
    /** Steers and interrupts in job stream order, never in control id order: ops ids do not sort by time. */
    controls: readonly ControlState[];
    stop: ControlState | null;
  };
  capacity: { ahead: number; max: number };
  pr: PrView | null;
  merge: { via: "human" | "factory" } | null;
}

export interface RunMemory {
  triedRetries: ReadonlySet<string>;
  checkedPrDispatch: ReadonlySet<TurnId>;
  runs: ReadonlyMap<string, RunStatus>;
  /** Runs this advanceJob run asked Render to cancel, so a refused cancel is not asked again. */
  cancelledRuns: ReadonlySet<string>;
  /** Stopped turns this run followed to their end, so a follow that could not end one falls to turn health. */
  followedTurns: ReadonlySet<TurnId>;
  /** This run's read of the attempt's PR. Every run reads again: a read never outlives its run. */
  pr: PrObservation | null;
  /** Re-reads in this run made because mergeability read unknown (contract §5.1). */
  unknownRereads: number;
  /** Why this run cannot read the PR (no App, no Pull requests read), so it waits instead of asking again. */
  prUnreadable: string | null;
}

export const freshRunMemory = (): RunMemory => ({
  triedRetries: new Set(),
  checkedPrDispatch: new Set(),
  runs: new Map(),
  cancelledRuns: new Set(),
  followedTurns: new Set(),
  pr: null,
  unknownRereads: 0,
  prUnreadable: null,
});

export type WaitReason = "turn" | "slot" | "answer" | "kept_sandbox" | "settled" | "ci" | "mergeability" | "owner" | "pr";

export interface TurnMove {
  stage: Stage;
  eventId: string;
}

export type JobStep =
  | { kind: "request_turn"; kindOf: TurnKind; cause: TurnCause; prompt: string; move: TurnMove | null }
  | { kind: "dispatch_turn"; turn: TurnId }
  | { kind: "check_run"; runId: string }
  | { kind: "revive_turn"; turn: TurnId; runId: string }
  | { kind: "end_lost_turn"; turn: TurnId }
  | { kind: "dispatch_pr"; turn: TurnId }
  | { kind: "revive_pr"; turn: TurnId; requestId: string }
  | { kind: "release"; sandboxId: SandboxId }
  | { kind: "cancel_run"; turn: TurnId; runId: string }
  | { kind: "deliver_control"; control: ControlState; turn: TurnId; sandboxId: SandboxId }
  | { kind: "follow_turn"; turn: TurnId; until: Date }
  | { kind: "end_pending_turn"; turn: TurnId; outcome: "cancelled" | "interrupted" }
  | { kind: "abandon_turn"; turn: TurnId; outcome: "cancelled" | "interrupted" }
  | { kind: "observe_pr"; number: number; only: "mergeability" | null }
  | { kind: "request_stop"; reason: "pr_closed" }
  | { kind: "record"; fact: ReactorFact }
  | { kind: "wait"; until: Date | null; on: WaitReason };

export type ReactorFact =
  | { kind: "control_settled"; control: ControlId; result: ControlSettle }
  | { kind: "job_settled"; cause: "stop" | "closed" }
  | { kind: "pr_observed"; observation: PrObservation; fingerprint: string; headOwned: boolean }
  | { kind: "human_merge"; observation: PrObservation };

type Wait = Extract<JobStep, { kind: "wait" }>;

const wait = (until: Date | null, on: WaitReason): Wait => ({ kind: "wait", until, on });

/** A pending turn with no dispatch holds nothing: no run will start it on a terminal job. */
const hasStartedTurn = (p: JobProgress) => p.live !== null && (p.live.state === "running" || p.live.dispatch !== null);

export function decideRelease(p: JobProgress, now: Date): JobStep | null {
  const { sandbox, released } = p.attempt;
  if (hasStartedTurn(p) || released || sandbox.state !== "attached") return null;
  if (p.job.stage === "merged") return { kind: "release", sandboxId: sandbox.sandboxId };
  if (p.job.stage !== "failed") return null;
  if (p.job.stageCause !== "turn_failed" || p.intents.stop) return { kind: "release", sandboxId: sandbox.sandboxId };
  const until = new Date(p.job.stageAt.getTime() + JOB_LIMITS.keptSandboxMs);
  return now < until ? wait(until, "kept_sandbox") : { kind: "release", sandboxId: sandbox.sandboxId };
}

const isTerminal = (p: JobProgress) => p.job.stage === "failed" || p.job.stage === "merged";

const RUN_IS_OVER: Readonly<Record<RunStatus, boolean>> = { pending: false, running: false, unknown: false, succeeded: true, failed: true, canceled: true };

export function decideTurnHealth(p: JobProgress, reads: RunMemory, now: Date): JobStep | null {
  const live = p.live;
  if (!live) return null;
  if (!live.dispatch) return live.state === "pending" && !isTerminal(p) ? { kind: "dispatch_turn", turn: live.id } : null;
  const silentAt = new Date(live.lastFactAt.getTime() + JOB_LIMITS.silentTurnMs);
  if (now < silentAt) return wait(silentAt, "turn");
  const run = reads.runs.get(live.dispatch.runId);
  if (run === undefined) return { kind: "check_run", runId: live.dispatch.runId };
  if (!RUN_IS_OVER[run]) return wait(new Date(now.getTime() + JOB_LIMITS.silentTurnMs), "turn");
  const revive = !isTerminal(p) && live.dispatch.generation < JOB_LIMITS.turnGenerations;
  return revive ? { kind: "revive_turn", turn: live.id, runId: live.dispatch.runId } : { kind: "end_lost_turn", turn: live.id };
}

export function decidePrDispatch(p: JobProgress, reads: RunMemory): JobStep | null {
  const latest = p.attempt.turns.at(-1);
  if (isTerminal(p) || p.intents.stop || !latest || latest.state !== "done" || latest.pr !== "none" || reads.checkedPrDispatch.has(latest.id)) return null;
  return { kind: "dispatch_pr", turn: latest.id };
}

export function decidePrRetry(p: JobProgress, reads: RunMemory): JobStep | null {
  if (isTerminal(p) || p.intents.stop) return null;
  const latest = p.attempt.turns.at(-1);
  if (!latest || latest.pr === "opened") return null;
  const newest = p.intents.prRetries.findLast((r) => r.turn === latest.id);
  if (!newest || (latest.prDispatchSeq ?? 0) > newest.seq || reads.triedRetries.has(newest.requestId)) return null;
  return { kind: "revive_pr", turn: latest.id, requestId: newest.requestId };
}

export function decideStart(p: JobProgress, now: Date): JobStep | null {
  if (p.job.stage !== "queued" || p.attempt.turns.length > 0) return null;
  if (p.capacity.ahead >= p.capacity.max) return wait(new Date(now.getTime() + JOB_LIMITS.slotPollMs), "slot");
  return { kind: "request_turn", kindOf: "start", cause: { kind: "start" }, prompt: p.job.task, move: null };
}

export function decideQuestion(p: JobProgress, now: Date): JobStep | null {
  const question = p.job.stage === "waiting" ? p.question : null;
  if (!question || hasStartedTurn(p)) return null;
  const answer = p.intents.answers.get(question.id);
  if (!answer) return wait(null, "answer");
  if (p.capacity.ahead >= p.capacity.max) return wait(new Date(now.getTime() + JOB_LIMITS.slotPollMs), "slot");
  return {
    kind: "request_turn",
    kindOf: "answer",
    cause: { kind: "answer", question: question.id },
    prompt: composeTurnPrompt({ kind: "answer", question, answer, job: { task: p.job.task, branch: p.job.branch } }),
    move: { stage: "queued", eventId: factoryEventId("resume", question.id) },
  };
}

/** A steer is applied once its turn sent a steer prompt after receiving it, or once a turn of its own was requested. */
export function steerApplied(control: Pick<ControlState, "id">, turns: readonly TurnView[]): boolean {
  return turns.some((t) => {
    if ((t.cause.kind === "steer" || t.cause.kind === "changes") && t.cause.control === control.id) return true;
    const received = t.controls.find((c) => c.id === control.id);
    return received !== undefined && t.lastSteerPromptSeq !== null && t.lastSteerPromptSeq > received.receivedSeq;
  });
}

const isLive = (t: TurnView) => t.state === "pending" || t.state === "running";

/**
 * The stop ladder (contract §3.4). Every row ends the live turn first, so the stage move is the turn's own
 * (stop:<job>#<attempt>) or, for a PR closed on GitHub, the one job_settled move with cause closed.
 * A running turn's run is cancelled before the stop file goes up, so runTurn cannot end the turn first, and
 * this run follows the driver's stopped line to the turn's end itself.
 */
export function decideStop(p: JobProgress, reads: RunMemory, now: Date): JobStep | null {
  const stop = p.intents.stop;
  if (!stop) return null;
  const outcome = stop.reason === "owner" ? "cancelled" : "interrupted";
  const live = p.live;
  if (live) {
    const abandonAt = stop.delivered?.turn === live.id ? stop.delivered.at.getTime() + JOB_LIMITS.stoppedTurnAbandonMs : null;
    const sandboxId = p.attempt.sandbox.state === "attached" ? p.attempt.sandbox.sandboxId : null;
    if (abandonAt !== null && now.getTime() >= abandonAt) return { kind: "abandon_turn", turn: live.id, outcome };
    if (reads.followedTurns.has(live.id)) return abandonAt === null ? null : wait(new Date(abandonAt), "turn");
    if (live.dispatch && !reads.cancelledRuns.has(live.dispatch.runId)) return { kind: "cancel_run", turn: live.id, runId: live.dispatch.runId };
    if (live.state === "pending") return { kind: "end_pending_turn", turn: live.id, outcome };
    if (abandonAt === null) return sandboxId ? { kind: "deliver_control", control: stop, turn: live.id, sandboxId } : { kind: "abandon_turn", turn: live.id, outcome };
    return { kind: "follow_turn", turn: live.id, until: new Date(abandonAt) };
  }
  if (!isTerminal(p)) {
    const prWait = waitForPrBeforeStop(p, stop, reads, now);
    if (prWait) return prWait;
    return { kind: "record", fact: { kind: "job_settled", cause: stop.reason === "owner" ? "stop" : "closed" } };
  }
  const queued = p.intents.controls.find((c) => !c.settled && !(c.kind === "steer" && steerApplied(c, p.attempt.turns)) && !(c.kind === "interrupt" && c.delivered));
  return queued ? { kind: "record", fact: { kind: "control_settled", control: queued.id, result: "superseded_by_stop" } } : null;
}

/**
 * No new effect starts after a stop, but one in flight finishes first (contract §3.4): an openPr run already
 * dispatched, or a done turn whose runTurn run is still alive and may dispatch one. Either may still push from the
 * sandbox, which the release after job_settled would cut off. A run that is over, or lost, holds nothing up.
 */
function waitForPrBeforeStop(p: JobProgress, stop: ControlState, reads: RunMemory, now: Date): JobStep | null {
  const latest = p.attempt.turns.at(-1);
  if (latest?.state !== "done") return null;
  const poll = wait(new Date(now.getTime() + JOB_LIMITS.pendingTurnPollMs), "turn");
  // pr.pushing can land before pr.dispatched names the run; give that push the abandon window, not forever.
  if (latest.pr === "dispatched" && !latest.prRunId) return now.getTime() < stop.requestedAt.getTime() + JOB_LIMITS.stoppedTurnAbandonMs ? poll : null;
  const pending = latest.pr === "dispatched" ? latest.prRunId : latest.pr === "none" && p.job.stage !== "waiting" ? (latest.dispatch?.runId ?? null) : null;
  if (!pending) return null;
  const run = reads.runs.get(pending);
  if (run === undefined) return { kind: "check_run", runId: pending };
  return RUN_IS_OVER[run] ? null : poll;
}

/** Where a message or an interrupt can act; a waiting job is answered through its question. */
export const STEER_STAGES: ReadonlySet<Stage> = new Set(["queued", "triage", "investigating", "implementing", "verifying", "pr"]);

/** Steers and interrupts, oldest first (contract §3.1). A steer is never dropped: one its turn did not apply becomes a turn of its own. */
export function decideControl(p: JobProgress, now: Date): JobStep | null {
  if (p.intents.stop) return null;
  const sandboxId = p.attempt.sandbox.state === "attached" ? p.attempt.sandbox.sandboxId : null;
  const live = p.live;
  const pollPending = () => wait(new Date(now.getTime() + JOB_LIMITS.pendingTurnPollMs), "turn");
  const controls = p.intents.controls;
  // An interrupt is for the turn live when it was recorded; a blocked steer never holds it back for a later turn.
  for (const control of controls) {
    if (control.kind !== "interrupt" || control.settled || control.delivered) continue;
    const forThisTurn = live !== null && live.requestedAt <= control.requestedAt;
    if (!forThisTurn) return { kind: "record", fact: { kind: "control_settled", control: control.id, result: "no_turn" } };
    return live.state === "running" && sandboxId ? { kind: "deliver_control", control, turn: live.id, sandboxId } : pollPending();
  }
  for (const [i, control] of controls.entries()) {
    if (control.settled || control.kind !== "steer" || steerApplied(control, p.attempt.turns)) continue;
    if (control.delivered && p.attempt.turns.some((t) => t.id === control.delivered?.turn && isLive(t))) continue;
    if (controls.slice(i + 1).some((later) => later.kind === "interrupt" && later.delivered)) {
      return { kind: "record", fact: { kind: "control_settled", control: control.id, result: "superseded_by_interrupt" } };
    }
    if (live) return live.state === "running" && sandboxId ? { kind: "deliver_control", control, turn: live.id, sandboxId } : pollPending();
    if (isTerminal(p)) return { kind: "record", fact: { kind: "control_settled", control: control.id, result: "no_turn" } };
    const latest = p.attempt.turns.at(-1);
    if (!latest || p.job.stage === "waiting" || (latest.state === "done" && (latest.pr === "none" || latest.pr === "dispatched"))) return null;
    if (p.capacity.ahead >= p.capacity.max) return wait(new Date(now.getTime() + JOB_LIMITS.slotPollMs), "slot");
    const prompt = composeTurnPrompt({ kind: "steer", message: control.text ?? "", job: { task: p.job.task, branch: p.job.branch } });
    return p.job.stage === "pr"
      ? { kind: "request_turn", kindOf: "changes", cause: { kind: "changes", from: "owner", control: control.id }, prompt, move: { stage: "implementing", eventId: factoryEventId("changes", "owner", control.id) } }
      : { kind: "request_turn", kindOf: "steer", cause: { kind: "steer", control: control.id }, prompt, move: null };
  }
  return null;
}

const later = (now: Date, ms: number) => new Date(now.getTime() + ms);

export const snapshotOf = ({ at: _, ...snapshot }: PrObservation): PrSnapshot => snapshot;

/** A read whose mergeability is unknown goes stale 5 s after it was taken, while the run has re-read it fewer than 3 times. */
const mergeabilityDue = (p: JobProgress, pr: PrObservation, reads: RunMemory, now: Date) =>
  p.job.stage === "pr" && pr.state === "open" && pr.mergeable === "unknown" && reads.unknownRereads < MERGEABILITY_POLL.rereads && now.getTime() >= pr.at.getTime() + MERGEABILITY_POLL.everyMs;

/**
 * Whether the attempt's PR still exists (contract §5.1 rows 1 to 3), at any stage but merged, once no turn is live and no
 * openPr run is in flight. A human merge settles the job wherever it is, failed included; a close stops it, except at
 * failed, where the job already ended. A failed job's open PR is polled for 30 days.
 */
export function decideSettle(p: JobProgress, reads: RunMemory, now: Date): JobStep | null {
  const pr = p.pr;
  if (!pr || p.job.stage === "merged" || p.live || p.attempt.turns.at(-1)?.pr === "dispatched") return null;
  if (reads.prUnreadable) return wait(later(now, JOB_LIMITS.quietPrPollMs), "pr");
  const read = reads.pr;
  if (!read || read.number !== pr.number) return { kind: "observe_pr", number: pr.number, only: null };
  if (mergeabilityDue(p, read, reads, now)) return { kind: "observe_pr", number: pr.number, only: "mergeability" };
  const fingerprint = fingerprintOf(snapshotOf(read));
  if (fingerprint !== pr.observed?.fingerprint) return { kind: "record", fact: { kind: "pr_observed", observation: read, fingerprint, headOwned: pr.ownedHeads.has(read.headSha) } };
  if (read.state === "merged") return p.merge ? null : { kind: "record", fact: { kind: "human_merge", observation: read } };
  if (read.state === "closed") return p.job.stage === "failed" || p.intents.stop ? null : { kind: "request_stop", reason: "pr_closed" };
  if (p.job.stage === "failed") {
    const until = p.job.stageAt.getTime() + JOB_LIMITS.failedPrWatchMs;
    return now.getTime() < until ? wait(new Date(Math.min(until, now.getTime() + JOB_LIMITS.quietPrPollMs)), "pr") : null;
  }
  return p.job.stage === "pr" ? null : wait(later(now, JOB_LIMITS.quietPrPollMs), "pr");
}

/**
 * The PR loop at stage pr (contract §5.1 rows 4 and 5, and the waits rows 6 to 9 will replace). A grant the installation
 * lacks and a head the factory did not push are handovers the board names from the observation, never "no CI".
 */
export function decidePr(p: JobProgress, reads: RunMemory, now: Date): JobStep | null {
  const read = reads.pr;
  if (p.job.stage !== "pr" || !p.pr || !read || read.state !== "open" || p.live || p.intents.stop) return null;
  if (read.checks.kind === "missing_permission" || !p.pr.ownedHeads.has(read.headSha)) return wait(later(now, JOB_LIMITS.quietPrPollMs), "owner");
  if (read.mergeable === "unknown") {
    return reads.unknownRereads < MERGEABILITY_POLL.rereads ? wait(new Date(read.at.getTime() + MERGEABILITY_POLL.everyMs), "mergeability") : wait(later(now, MERGEABILITY_POLL.thenMs), "mergeability");
  }
  const seenAt = p.pr.headSeenAt.get(read.headSha) ?? read.at;
  const busy = read.checks.value.kind === "pending" || now.getTime() - seenAt.getTime() < JOB_LIMITS.freshHeadMs;
  return busy ? wait(later(now, JOB_LIMITS.busyPrPollMs), "ci") : wait(later(now, JOB_LIMITS.quietPrPollMs), "owner");
}

export function nextJobStep(p: JobProgress, reads: RunMemory, now: Date): JobStep {
  const waits: Wait[] = [];
  const deciders = [
    () => decideStop(p, reads, now),
    () => decideRelease(p, now),
    () => decideControl(p, now),
    () => decideTurnHealth(p, reads, now),
    () => decidePrDispatch(p, reads),
    () => decidePrRetry(p, reads),
    // After the PR dispatch check, so a done turn's openPr is in flight (pr dispatched) before the PR is read.
    () => decideSettle(p, reads, now),
    () => decideQuestion(p, now),
    () => decideStart(p, now),
    () => decidePr(p, reads, now),
  ];
  for (const decide of deciders) {
    const step = decide();
    if (!step) continue;
    if (step.kind !== "wait") return step;
    waits.push(step);
  }
  const earliest = waits.reduce<Wait | null>((min, w) => (w.until && (!min?.until || w.until < min.until) ? w : min), null);
  return earliest ?? waits[0] ?? wait(null, hasStartedTurn(p) ? "turn" : "settled");
}

import type { AttemptNumber, JobId, SandboxId, TurnId } from "./ids";
import { factoryEventId, type Stage, type StoredCause } from "./stages";
import type { RunStatus } from "./dispatch";
import { composeTurnPrompt } from "./prompts";
import type { Answer, Question, QuestionId } from "./questions";
import type { SandboxSlot, TurnCause, TurnKind, TurnState } from "./turns";

export const JOB_LIMITS = { keptSandboxMs: 3 * 24 * 3_600_000, slotPollMs: 30_000, silentTurnMs: 2 * 60_000, turnGenerations: 5 } as const;

export interface TurnView {
  id: TurnId;
  n: number;
  state: TurnState;
  dispatch: { generation: number; runId: string } | null;
  /** DB time of the turn's latest fact on its own stream or the attempt stream. */
  lastFactAt: Date;
  pr: "none" | "dispatched" | "opened" | "failed";
  prDispatchSeq: number | null;
}

export interface PrRetry {
  requestId: string;
  turn: TurnId;
  seq: number;
}

export interface JobProgress {
  job: { id: JobId; task: string; branch: string; stage: Stage; stageAt: Date; stageCause: StoredCause | null; version: number };
  wake: { version: number };
  attempt: { n: AttemptNumber; version: number; sandbox: SandboxSlot; released: boolean; turns: readonly TurnView[] };
  live: TurnView | null;
  /** The open question, only while the job is waiting. */
  question: Question | null;
  intents: { prRetries: readonly PrRetry[]; answers: ReadonlyMap<QuestionId, Answer> };
  capacity: { otherLiveJobs: number; max: number };
}

export interface RunMemory {
  triedRetries: ReadonlySet<string>;
  checkedPrDispatch: ReadonlySet<TurnId>;
  runs: ReadonlyMap<string, RunStatus>;
}

export const freshRunMemory = (): RunMemory => ({ triedRetries: new Set(), checkedPrDispatch: new Set(), runs: new Map() });

export type WaitReason = "turn" | "slot" | "answer" | "kept_sandbox" | "settled";

/** A stage move a request carries; requestTurn applies it at the turn.requested row's DB time. */
export interface TurnMove {
  stage: Stage;
  eventId: string;
}

export type JobStep =
  | { kind: "request_turn"; kindOf: TurnKind; cause: TurnCause; prompt: string; move: TurnMove | null }
  | { kind: "dispatch_turn"; turn: TurnId }
  | { kind: "check_run"; runId: string }
  | { kind: "revive_turn"; turn: TurnId }
  | { kind: "end_lost_turn"; turn: TurnId }
  | { kind: "dispatch_pr"; turn: TurnId }
  | { kind: "revive_pr"; turn: TurnId; requestId: string }
  | { kind: "release"; sandboxId: SandboxId }
  | { kind: "wait"; until: Date | null; on: WaitReason };

type Wait = Extract<JobStep, { kind: "wait" }>;

const wait = (until: Date | null, on: WaitReason): Wait => ({ kind: "wait", until, on });

/** A pending turn with no dispatch holds nothing: no run will start it on a terminal job. */
const hasStartedTurn = (p: JobProgress) => p.live !== null && (p.live.state === "running" || p.live.dispatch !== null);

export function decideRelease(p: JobProgress, now: Date): JobStep | null {
  const { sandbox, released } = p.attempt;
  if (hasStartedTurn(p) || released || sandbox.state !== "attached") return null;
  if (p.job.stage === "merged") return { kind: "release", sandboxId: sandbox.sandboxId };
  if (p.job.stage !== "failed") return null;
  if (p.job.stageCause !== "turn_failed") return { kind: "release", sandboxId: sandbox.sandboxId };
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
  return revive ? { kind: "revive_turn", turn: live.id } : { kind: "end_lost_turn", turn: live.id };
}

export function decidePrDispatch(p: JobProgress, reads: RunMemory): JobStep | null {
  const latest = p.attempt.turns.at(-1);
  if (isTerminal(p) || !latest || latest.state !== "done" || latest.pr !== "none" || reads.checkedPrDispatch.has(latest.id)) return null;
  return { kind: "dispatch_pr", turn: latest.id };
}

export function decidePrRetry(p: JobProgress, reads: RunMemory): JobStep | null {
  if (isTerminal(p)) return null;
  const latest = p.attempt.turns.at(-1);
  for (const retry of p.intents.prRetries) {
    const turn = p.attempt.turns.find((t) => t.id === retry.turn);
    if (!turn || turn !== latest || turn.pr === "opened" || (turn.prDispatchSeq ?? 0) > retry.seq || reads.triedRetries.has(retry.requestId)) continue;
    return { kind: "revive_pr", turn: turn.id, requestId: retry.requestId };
  }
  return null;
}

export function decideStart(p: JobProgress, now: Date): JobStep | null {
  if (p.job.stage !== "queued" || p.attempt.turns.length > 0) return null;
  if (p.capacity.otherLiveJobs >= p.capacity.max) return wait(new Date(now.getTime() + JOB_LIMITS.slotPollMs), "slot");
  return { kind: "request_turn", kindOf: "start", cause: { kind: "start" }, prompt: p.job.task, move: null };
}

export function decideQuestion(p: JobProgress, now: Date): JobStep | null {
  const question = p.job.stage === "waiting" ? p.question : null;
  if (!question || hasStartedTurn(p)) return null;
  const answer = p.intents.answers.get(question.id);
  if (!answer) return wait(null, "answer");
  if (p.capacity.otherLiveJobs >= p.capacity.max) return wait(new Date(now.getTime() + JOB_LIMITS.slotPollMs), "slot");
  return {
    kind: "request_turn",
    kindOf: "answer",
    cause: { kind: "answer", question: question.id },
    prompt: composeTurnPrompt({ kind: "answer", question, answer, job: { task: p.job.task, branch: p.job.branch } }),
    move: { stage: "queued", eventId: factoryEventId("resume", question.id) },
  };
}

export function nextJobStep(p: JobProgress, reads: RunMemory, now: Date): JobStep {
  const waits: Wait[] = [];
  for (const step of [decideRelease(p, now), decideTurnHealth(p, reads, now), decidePrDispatch(p, reads), decidePrRetry(p, reads), decideQuestion(p, now), decideStart(p, now)]) {
    if (!step) continue;
    if (step.kind !== "wait") return step;
    waits.push(step);
  }
  const earliest = waits.reduce<Wait | null>((min, w) => (w.until && (!min?.until || w.until < min.until) ? w : min), null);
  return earliest ?? waits[0] ?? wait(null, hasStartedTurn(p) ? "turn" : "settled");
}

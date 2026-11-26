import type { AttemptNumber, JobId, SandboxId, TurnId } from "./ids";
import type { Cause, Stage } from "./stages";
import type { SandboxSlot, TurnCause, TurnKind, TurnState } from "./turns";

export const JOB_LIMITS = { keptSandboxMs: 3 * 24 * 3_600_000, slotPollMs: 30_000 } as const;

export interface TurnView {
  id: TurnId;
  n: number;
  state: TurnState;
  dispatch: { generation: number; runId: string } | null;
  pr: "none" | "dispatched" | "opened" | "failed";
  prDispatchSeq: number | null;
}

export interface PrRetry {
  requestId: string;
  turn: TurnId;
  seq: number;
}

export interface JobProgress {
  job: { id: JobId; task: string; stage: Stage; stageAt: Date; stageCause: Cause | null; version: number };
  wake: { version: number };
  attempt: { n: AttemptNumber; version: number; sandbox: SandboxSlot; released: boolean; turns: readonly TurnView[] };
  live: TurnView | null;
  intents: { prRetries: readonly PrRetry[] };
  /** Advisory: requestTurn counts again under its lock. */
  capacity: { otherLiveJobs: number; max: number };
}

export interface RunMemory {
  triedRetries: ReadonlySet<string>;
}

export type WaitReason = "turn" | "slot" | "kept_sandbox" | "settled";

export type JobStep =
  | { kind: "request_turn"; kindOf: TurnKind; cause: TurnCause; prompt: string }
  | { kind: "dispatch_turn"; turn: TurnId }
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

export function decideTurnHealth(p: JobProgress): JobStep | null {
  if (isTerminal(p)) return null;
  return p.live?.state === "pending" && !p.live.dispatch ? { kind: "dispatch_turn", turn: p.live.id } : null;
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

/** A claimed job that found no free slot sits in queued with no turn until a slot frees. */
export function decideStart(p: JobProgress, now: Date): JobStep | null {
  if (p.job.stage !== "queued" || p.attempt.turns.length > 0) return null;
  if (p.capacity.otherLiveJobs >= p.capacity.max) return wait(new Date(now.getTime() + JOB_LIMITS.slotPollMs), "slot");
  return { kind: "request_turn", kindOf: "start", cause: { kind: "start" }, prompt: p.job.task };
}

export function nextJobStep(p: JobProgress, reads: RunMemory, now: Date): JobStep {
  const waits: Wait[] = [];
  for (const step of [decideRelease(p, now), decideTurnHealth(p), decidePrRetry(p, reads), decideStart(p, now)]) {
    if (!step) continue;
    if (step.kind !== "wait") return step;
    waits.push(step);
  }
  const earliest = waits.reduce<Wait | null>((min, w) => (w.until && (!min?.until || w.until < min.until) ? w : min), null);
  return earliest ?? wait(null, hasStartedTurn(p) ? "turn" : "settled");
}

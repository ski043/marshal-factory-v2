import type { AttemptNumber, JobId, SandboxId, TurnId } from "./ids";
import type { Cause, Stage } from "./stages";
import type { SandboxSlot, TurnState } from "./turns";

export const JOB_LIMITS = { keptSandboxMs: 3 * 24 * 3_600_000 } as const;

export interface TurnView {
  id: TurnId;
  n: number;
  state: TurnState;
  dispatch: { generation: number; runId: string } | null;
  pr: "none" | "dispatched" | "opened" | "failed";
  /** The event seq of the turn's latest pr.dispatched, which orders it against a Retry PR intent. */
  prDispatchSeq: number | null;
}

export interface PrRetry {
  requestId: string;
  turn: TurnId;
  seq: number;
}

/** Everything advanceJob decides from, folded by loadJobProgress from job:<id>, the current attempt and the job's wake row. */
export interface JobProgress {
  job: { id: JobId; stage: Stage; stageAt: Date; stageCause: Cause | null; version: number };
  wake: { version: number };
  attempt: { n: AttemptNumber; version: number; sandbox: SandboxSlot; released: boolean; turns: readonly TurnView[] };
  live: TurnView | null;
  intents: { prRetries: readonly PrRetry[] };
}

/** What this run already did that left no fact: a Retry PR that revivePr declined is not tried again in the same run. */
export interface LiveReads {
  triedRetries: ReadonlySet<string>;
}

export type WaitReason = "turn" | "kept_sandbox" | "settled";

export type JobStep =
  | { kind: "dispatch_turn"; turn: TurnId }
  | { kind: "revive_pr"; turn: TurnId; requestId: string }
  | { kind: "release"; sandboxId: SandboxId }
  | { kind: "wait"; until: Date | null; on: WaitReason };

type Wait = Extract<JobStep, { kind: "wait" }>;

const wait = (until: Date | null, on: WaitReason): Wait => ({ kind: "wait", until, on });

export function decideRelease(p: JobProgress, now: Date): JobStep | null {
  const { sandbox, released } = p.attempt;
  if (p.live || released || sandbox.state !== "attached") return null;
  if (p.job.stage === "merged") return { kind: "release", sandboxId: sandbox.sandboxId };
  if (p.job.stage !== "failed") return null;
  if (p.job.stageCause !== "turn_failed") return { kind: "release", sandboxId: sandbox.sandboxId };
  const until = new Date(p.job.stageAt.getTime() + JOB_LIMITS.keptSandboxMs);
  return now < until ? wait(until, "kept_sandbox") : { kind: "release", sandboxId: sandbox.sandboxId };
}

export function decideTurnHealth(p: JobProgress): JobStep | null {
  return p.live?.state === "pending" && !p.live.dispatch ? { kind: "dispatch_turn", turn: p.live.id } : null;
}

/** A Retry PR is acted on once a pr.dispatched for its turn is newer than the intent. */
export function decidePrRetry(p: JobProgress, reads: LiveReads): JobStep | null {
  for (const retry of p.intents.prRetries) {
    const turn = p.attempt.turns.find((t) => t.id === retry.turn);
    if (!turn || turn.pr === "opened" || (turn.prDispatchSeq ?? 0) > retry.seq || reads.triedRetries.has(retry.requestId)) continue;
    return { kind: "revive_pr", turn: turn.id, requestId: retry.requestId };
  }
  return null;
}

/**
 * Pure and total. The first sub-decider that returns a step other than a wait wins. If all wait, the earliest `until` wins.
 * The same (progress, reads, now) always gives the same step, which is what makes every retry converge.
 */
export function nextJobStep(p: JobProgress, reads: LiveReads, now: Date): JobStep {
  const waits: Wait[] = [];
  for (const step of [decideRelease(p, now), decideTurnHealth(p), decidePrRetry(p, reads)]) {
    if (!step) continue;
    if (step.kind !== "wait") return step;
    waits.push(step);
  }
  const earliest = waits.reduce<Wait | null>((min, w) => (w.until && (!min?.until || w.until < min.until) ? w : min), null);
  return earliest ?? wait(null, p.live ? "turn" : "settled");
}

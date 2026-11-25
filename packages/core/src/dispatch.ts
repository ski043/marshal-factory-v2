import { isTerminalTurn, type TurnState } from "./turns";

export type TaskName = "runTurn" | "openPr";
export type RunStatus = "pending" | "running" | "succeeded" | "failed" | "canceled" | "unknown";

export interface TaskStarter {
  /** A repeated key within 24 h returns the first run, on the same workflow version. */
  start(task: TaskName, args: unknown[], idempotencyKey: string): Promise<{ runId: string }>;
  status(runId: string): Promise<RunStatus>;
}

export type Revive = { kind: "done" } | { kind: "alive" } | { kind: "dispatch"; generation: number };

export type LastDispatch = { generation: number; runId: string } | null;

function revive(done: boolean, last: LastDispatch, run: RunStatus | null): Revive {
  if (done) return { kind: "done" };
  if (last && (run === "pending" || run === "running" || run === "unknown")) return { kind: "alive" };
  return { kind: "dispatch", generation: (last?.generation ?? 0) + 1 };
}

export const decideRevive = (turn: { state: TurnState; lastDispatch: LastDispatch }, run: RunStatus | null): Revive => revive(isTerminalTurn(turn.state), turn.lastDispatch, run);

/** An open PR is done; any other end of the last openPr run, a refusal included, may go again once its cause is fixed. */
export const decidePrRevive = (pr: { opened: boolean; lastDispatch: LastDispatch }, run: RunStatus | null): Revive => revive(pr.opened, pr.lastDispatch, run);

export interface RetryPolicy {
  maxRetries: number;
  waitDurationMs: number;
  backoffScaling: number;
}

/** The one source of each task's Render retry policy: index.ts registers it, and isLastAttempt reads it. */
export const RETRY = {
  runTurn: { maxRetries: 6, waitDurationMs: 5_000, backoffScaling: 2 },
  openPr: { maxRetries: 4, waitDurationMs: 10_000, backoffScaling: 2 },
} as const satisfies Record<TaskName, RetryPolicy>;

/**
 * Which attempt of a task run this process is. On the last one a failure Render would otherwise retry is final, so the
 * task records a terminal outcome instead of leaving the turn or PR open with no run behind it.
 */
export interface TaskAttempt {
  runId: string;
  last: boolean;
}

/** `n` counts from 1; Render runs a task 1 + maxRetries times. */
export const taskAttempt = (task: TaskName, runId: string, n: number): TaskAttempt => ({ runId, last: n > RETRY[task].maxRetries });

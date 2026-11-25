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

function revive(done: boolean, last: LastDispatch, run: RunStatus | null, taken = 0): Revive {
  if (done) return { kind: "done" };
  if (last && (run === "pending" || run === "running" || run === "unknown")) return { kind: "alive" };
  return { kind: "dispatch", generation: Math.max(last?.generation ?? 0, taken) + 1 };
}

export const decideRevive = (turn: { state: TurnState; lastDispatch: LastDispatch }, run: RunStatus | null): Revive => revive(isTerminalTurn(turn.state), turn.lastDispatch, run);

/** Generation 1 is runTurn's key, which may hold a run it started but never recorded, so a revival starts at 2. */
export const decidePrRevive = (pr: { opened: boolean; lastDispatch: LastDispatch }, run: RunStatus | null): Revive => revive(pr.opened, pr.lastDispatch, run, 1);

export interface RetryPolicy {
  maxRetries: number;
  waitDurationMs: number;
  backoffScaling: number;
}

export const TASK_TIMEOUT_SECONDS = { runTurn: 4 * 3_600, openPr: 1_800 } as const satisfies Record<TaskName, number>;

export const RETRY = {
  runTurn: { maxRetries: 6, waitDurationMs: 5_000, backoffScaling: 2 },
  openPr: { maxRetries: 4, waitDurationMs: 10_000, backoffScaling: 2 },
} as const satisfies Record<TaskName, RetryPolicy>;

export interface TaskAttempt {
  runId: string;
  last: boolean;
}

/** `n` counts from 1; Render runs a task 1 + maxRetries times. */
export const taskAttempt = (task: TaskName, runId: string, n: number): TaskAttempt => ({ runId, last: n > RETRY[task].maxRetries });

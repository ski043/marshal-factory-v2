import { isTerminalTurn, type TurnState } from "./turns";

export type TaskName = "runTurn" | "openPr";
export type RunStatus = "pending" | "running" | "succeeded" | "failed" | "canceled" | "unknown";

export interface TaskStarter {
  /** A repeated key within 24 h returns the first run, on the same workflow version. */
  start(task: TaskName, args: unknown[], idempotencyKey: string): Promise<{ runId: string }>;
  status(runId: string): Promise<RunStatus>;
}

export type Revive = { kind: "done" } | { kind: "alive" } | { kind: "dispatch"; generation: number };

/** A status this build can't read counts as alive: a second live run costs more than a late revive. */
export function decideRevive(turn: { state: TurnState; lastDispatch: { generation: number; runId: string } | null }, run: RunStatus | null): Revive {
  if (isTerminalTurn(turn.state)) return { kind: "done" };
  if (turn.lastDispatch && (run === "pending" || run === "running" || run === "unknown")) return { kind: "alive" };
  return { kind: "dispatch", generation: (turn.lastDispatch?.generation ?? 0) + 1 };
}

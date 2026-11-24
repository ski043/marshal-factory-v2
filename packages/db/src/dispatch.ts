import { decideRevive, type TaskStarter, turnStateOf, type TurnId } from "@factory/core";
import { turnDispatched } from "@factory/events";
import type { Db } from "./pool";
import { readStream } from "./read";
import { append } from "./store";
import { attemptStream } from "./streams";
import { loadTurnProgress, turnHome } from "./turns";

/** Starts runTurn under the key runTurn:<turn>:<generation>, then records turn.dispatched. `extra` is a second task argument, for ops runs only. */
export async function dispatchTurn(db: Db, tasks: TaskStarter, turn: TurnId, { generation = 1, extra }: { generation?: number; extra?: unknown } = {}): Promise<{ runId: string }> {
  const { job, attempt } = await turnHome(db, turn);
  const { runId } = await tasks.start("runTurn", extra === undefined ? [turn] : [turn, extra], `runTurn:${turn}:${generation}`);
  await db.transaction((tx) =>
    append(tx, attemptStream(job, attempt), [
      { type: turnDispatched, source: "factory", payload: { turn_id: turn, generation, run_id: runId }, idempotencyKey: `turn-dispatched:${turn}:${generation}` },
    ]),
  );
  return { runId };
}

/** Dispatches the next generation when the turn is not terminal and its last run is gone. Safe to call any time. */
export async function reviveTurn(db: Db, tasks: TaskStarter, turn: TurnId): Promise<"done" | "alive" | { dispatched: number; runId: string }> {
  const progress = await loadTurnProgress(db, turn);
  let lastDispatch: { generation: number; runId: string } | null = null;
  for (const fact of await readStream(db, attemptStream(progress.job.id, progress.attempt), 0, 10_000)) {
    if (fact.type !== turnDispatched.type) continue;
    const { turn_id, generation, run_id } = turnDispatched.payload.parse(fact.payload);
    if (turn_id === turn && generation > (lastDispatch?.generation ?? 0)) lastDispatch = { generation, runId: run_id };
  }
  const decision = decideRevive({ state: turnStateOf(progress.turn.life), lastDispatch }, lastDispatch ? await tasks.status(lastDispatch.runId) : null);
  if (decision.kind !== "dispatch") return decision.kind;
  const { runId } = await dispatchTurn(db, tasks, turn, { generation: decision.generation });
  return { dispatched: decision.generation, runId };
}

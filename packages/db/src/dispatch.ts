import { decideRevive, type Revive, type TaskStarter, turnStateOf, type TurnId } from "@factory/core";
import { turnDispatched } from "@factory/events";
import type { Db, Queryable } from "./pool";
import { readStream } from "./read";
import { append, VersionConflict } from "./store";
import { attemptStream } from "./streams";
import { loadTurnProgress, turnHome } from "./turns";

export async function dispatchTurn(db: Db, tasks: TaskStarter, turn: TurnId, { generation = 1, ops }: { generation?: number; ops?: unknown } = {}): Promise<{ runId: string }> {
  const { job, attempt } = await turnHome(db, turn);
  const { runId } = await tasks.start("runTurn", ops === undefined ? [turn] : [turn, ops], `runTurn:${turn}:${generation}`);
  const fact = { type: turnDispatched, source: "factory", payload: { turn_id: turn, generation, run_id: runId }, idempotencyKey: `turn-dispatched:${turn}:${generation}` };
  for (let tries = 1; ; tries++) {
    try {
      await db.transaction((tx) => append(tx, attemptStream(job, attempt), [fact]));
      return { runId };
    } catch (error) {
      // The run it just started may record its first fact at the same version.
      if (!(error instanceof VersionConflict) || tries >= 3) throw error;
    }
  }
}

/** What reviveTurn would do now, without doing it: the job page shows Resume when this is a dispatch. */
export async function revivalOf(db: Queryable, tasks: TaskStarter, turn: TurnId): Promise<Revive> {
  const progress = await loadTurnProgress(db, turn);
  let lastDispatch: { generation: number; runId: string } | null = null;
  for (const fact of await readStream(db, attemptStream(progress.job.id, progress.attempt), 0, 10_000)) {
    if (fact.type !== turnDispatched.type) continue;
    const { turn_id, generation, run_id } = turnDispatched.payload.parse(fact.payload);
    if (turn_id === turn && generation > (lastDispatch?.generation ?? 0)) lastDispatch = { generation, runId: run_id };
  }
  return decideRevive({ state: turnStateOf(progress.turn.life), lastDispatch }, lastDispatch ? await tasks.status(lastDispatch.runId) : null);
}

export async function reviveTurn(db: Db, tasks: TaskStarter, turn: TurnId): Promise<"done" | "alive" | { dispatched: number; runId: string }> {
  const decision = await revivalOf(db, tasks, turn);
  if (decision.kind !== "dispatch") return decision.kind;
  const { runId } = await dispatchTurn(db, tasks, turn, { generation: decision.generation });
  return { dispatched: decision.generation, runId };
}

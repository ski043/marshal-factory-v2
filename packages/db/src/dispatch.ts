import { decidePrRevive, decideRevive, type LastDispatch, type Revive, type TaskStarter, turnStateOf, type TurnId } from "@factory/core";
import { prDispatched, prOpened, turnDispatched } from "@factory/events";
import type { Db } from "./pool";
import { readStream } from "./read";
import { append, VersionConflict } from "./store";
import { attemptStream } from "./streams";
import { loadTurnProgress, recordTurnFact, turnHome } from "./turns";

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

export async function revivalDecision(db: Db, tasks: TaskStarter, turn: TurnId): Promise<Revive> {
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
  const decision = await revivalDecision(db, tasks, turn);
  if (decision.kind !== "dispatch") return decision.kind;
  const { runId } = await dispatchTurn(db, tasks, turn, { generation: decision.generation });
  return { dispatched: decision.generation, runId };
}

/**
 * Starts openPr again for a turn that ended done and has no open PR, once its last openPr run is over: after a failure
 * on every attempt, or a refusal whose cause the operator fixed. Each generation has its own Render key.
 */
export async function revivePr(db: Db, tasks: TaskStarter, turn: TurnId): Promise<"done" | "alive" | "not_done" | { dispatched: number; runId: string }> {
  const progress = await loadTurnProgress(db, turn);
  if (progress.turn.life.phase !== "ended" || progress.turn.life.outcome !== "done") return "not_done";
  let lastDispatch: LastDispatch = null;
  let opened = false;
  for (const fact of await readStream(db, attemptStream(progress.job.id, progress.attempt), 0, 10_000)) {
    if (fact.type === prOpened.type) opened ||= prOpened.payload.parse(fact.payload).turn_id === turn;
    if (fact.type !== prDispatched.type) continue;
    const { turn_id, generation = 1, run_id } = prDispatched.payload.parse(fact.payload);
    if (turn_id === turn && generation > (lastDispatch?.generation ?? 0)) lastDispatch = { generation, runId: run_id };
  }
  const decision = decidePrRevive({ opened, lastDispatch }, lastDispatch ? await tasks.status(lastDispatch.runId) : null);
  if (decision.kind !== "dispatch") return decision.kind;
  const generation = decision.generation;
  const input = { job: progress.job.id, attempt: progress.attempt, turn_id: turn, request_seq: progress.turn.prRequestSeq };
  const { runId } = await tasks.start("openPr", [input], generation === 1 ? `openPr:${turn}` : `openPr:${turn}:${generation}`);
  await recordTurnFact(db, progress, { kind: "pr_dispatched", requestSeq: progress.turn.prRequestSeq, runId, generation });
  return { dispatched: generation, runId };
}

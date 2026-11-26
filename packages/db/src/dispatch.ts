import { decidePrRevive, decideRevive, type LastDispatch, nextTurnStep, openPrKey, type Revive, type TaskStarter, type TurnId, turnOpensPr, type TurnProgress, turnStateOf } from "@factory/core";
import { isRetriablePrFailure, prDispatched, prFailed, prOpened, type StoredPrFailure, turnDispatched, turnRequested } from "@factory/events";
import { and, desc, eq } from "drizzle-orm";
import type { Db } from "./pool";
import { type LogEvent, readStream } from "./read";
import { jobs, turns } from "./schema";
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

async function revivalDecision(db: Db, tasks: TaskStarter, turn: TurnId): Promise<Revive> {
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

export async function dispatchFirstPr(db: Db, tasks: TaskStarter, turn: TurnId): Promise<"not_wanted" | { runId: string }> {
  for (let tries = 1; ; tries++) {
    const progress = await loadTurnProgress(db, turn);
    const step = nextTurnStep(progress);
    if (step.kind !== "dispatch_pr") return "not_wanted";
    const input = { job: progress.job.id, attempt: progress.attempt, turn_id: turn, request_seq: step.requestSeq };
    const { runId } = await tasks.start("openPr", [input], openPrKey(turn));
    const recorded = await recordTurnFact(db, progress, { kind: "pr_dispatched", requestSeq: step.requestSeq, runId, generation: 1 });
    if (recorded !== "conflict") return { runId };
    if (tries >= 3) throw new Error(`could not record pr.dispatched for turn ${turn} (run ${runId}): the attempt stream moved ${tries} times`);
  }
}

export type PrRevival = PrRetryBlock | "alive" | { dispatched: number; runId: string };

function prFactsOf(facts: readonly LogEvent[], turn: TurnId) {
  let lastDispatch: LastDispatch = null;
  let opened = false;
  let failure: StoredPrFailure | null = null;
  let requested = false;
  let superseded = false;
  for (const fact of facts) {
    if (fact.type === turnRequested.type) {
      const isThis = turnRequested.payload.parse(fact.payload).turn_id === turn;
      superseded ||= requested && !isThis;
      requested ||= isThis;
    }
    if (fact.type === prOpened.type) opened ||= prOpened.payload.parse(fact.payload).turn_id === turn;
    if (fact.type === prFailed.type) {
      const failed = prFailed.payload.parse(fact.payload);
      if (failed.turn_id === turn) failure = failed.reason;
    }
    if (fact.type !== prDispatched.type) continue;
    const { turn_id, generation = 1, run_id } = prDispatched.payload.parse(fact.payload);
    if (turn_id === turn && generation > (lastDispatch?.generation ?? 0)) lastDispatch = { generation, runId: run_id };
  }
  return { lastDispatch, opened, failure, superseded };
}

export type PrRetryBlock = "not_done" | "waiting" | "superseded" | "done" | { refused: StoredPrFailure };

function retryBlock(p: TurnProgress, facts: ReturnType<typeof prFactsOf>): PrRetryBlock | null {
  if (p.turn.life.phase !== "ended" || p.turn.life.outcome !== "done") return "not_done";
  if (!turnOpensPr(p.turn)) return "waiting";
  if (facts.superseded) return "superseded";
  if (facts.opened) return "done";
  if (facts.failure && !isRetriablePrFailure(facts.failure)) return { refused: facts.failure };
  return null;
}

export async function prRetryBlock(db: Db, turn: TurnId): Promise<PrRetryBlock | null> {
  const progress = await loadTurnProgress(db, turn);
  return retryBlock(progress, prFactsOf(await readStream(db, attemptStream(progress.job.id, progress.attempt), 0, 10_000), turn));
}

export async function revivePr(db: Db, tasks: TaskStarter, turn: TurnId): Promise<PrRevival> {
  const progress = await loadTurnProgress(db, turn);
  const stream = attemptStream(progress.job.id, progress.attempt);
  const { lastDispatch } = prFactsOf(await readStream(db, stream, 0, 10_000), turn);
  const run = lastDispatch ? await tasks.status(lastDispatch.runId) : null;
  const settled = prFactsOf(await readStream(db, stream, 0, 10_000), turn);
  if ((settled.lastDispatch?.generation ?? 0) > (lastDispatch?.generation ?? 0)) return "alive";
  const block = retryBlock(progress, settled);
  if (block) return block;
  const decision = decidePrRevive({ opened: settled.opened, lastDispatch }, run);
  if (decision.kind !== "dispatch") return decision.kind;
  const generation = decision.generation;
  const input = { job: progress.job.id, attempt: progress.attempt, turn_id: turn, request_seq: progress.turn.prRequestSeq };
  const { runId } = await tasks.start("openPr", [input], openPrKey(turn, generation));
  const fact = { kind: "pr_dispatched", requestSeq: progress.turn.prRequestSeq, runId, generation } as const;
  // The run it just started may record its first fact at the same version.
  for (let p = progress, tries = 1; (await recordTurnFact(db, p, fact)) === "conflict"; tries++) {
    if (tries >= 3) throw new Error(`could not record pr.dispatched generation ${generation} for turn ${turn} (run ${runId}): the attempt stream moved ${tries} times`);
    if (prFactsOf(await readStream(db, stream, 0, 10_000), turn).superseded) return "superseded";
    p = await loadTurnProgress(db, turn);
  }
  return { dispatched: generation, runId };
}

export async function isLatestTurn(db: Db, turn: TurnId): Promise<boolean> {
  const { job, attempt } = await turnHome(db, turn);
  const [latest] = await db
    .select({ id: turns.id })
    .from(turns)
    .innerJoin(jobs, and(eq(jobs.id, turns.job), eq(jobs.attempt, turns.attempt)))
    .where(and(eq(turns.job, job), eq(turns.attempt, attempt)))
    .orderBy(desc(turns.n))
    .limit(1);
  return latest?.id === turn;
}

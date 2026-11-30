import { type AttemptNumber, causeKey, type CommandId, causeOrigin, type JobId, type Stage, type TaskStarter, type TurnCause, type TurnId, type TurnKind, type TurnMove, type TurnOutcome, turnOpensPr } from "@factory/core";
import { commandEnded, commandRequested, stageReported, turnEnded, turnRequested } from "@factory/events";
import { and, desc, eq, isNotNull, sql } from "drizzle-orm";
import { turnIdOf } from "./jobs";
import type { Queryable, Tx } from "./pool";
import { prStateOf } from "./pr";
import { readStream } from "./read";
import { events, jobs, turns } from "./schema";
import { moveStage } from "./stage";
import { insertEvents, VersionConflict } from "./store";
import { attemptStream, turnStream } from "./streams";
import { kickJob, wakeJob } from "./wakes";

export interface TurnRequest {
  kind: TurnKind;
  cause: TurnCause;
  prompt: string;
  model: string | null;
  resume: "previous" | { sessionId: string };
  move?: TurnMove | null;
}

export interface AttemptAt {
  job: { id: JobId };
  attempt: { n: AttemptNumber; version: number };
}

export type TurnRequestResult =
  | { kind: "requested"; turn: TurnId; n: number; resume: { sessionId: string } | null }
  | { kind: "already"; turn: TurnId }
  | { kind: "busy"; turn: TurnId }
  | { kind: "busy"; command: CommandId }
  | { kind: "no_slot" }
  | { kind: "conflict" };

const pendingTurnCanStart = sql`(t.run_id is not null or j.stage not in ('failed', 'merged'))`;

export async function otherLiveJobs(db: Queryable, except: JobId | null): Promise<number> {
  const { rows } = await db.execute<{ n: number }>(sql`
    select count(distinct t.job)::int as n from turns t join jobs j on j.id = t.job
    where (t.state = 'running' or (t.state = 'pending' and ${pendingTurnCanStart})) and t.job is distinct from ${except}::text`);
  return rows[0]?.n ?? 0;
}

/** An answered job already ran in this attempt, so like any follow-up it queues ahead of every new job (rank 0 before 1). */
const waitingForSlot = sql`waiting as (
  select j.id, j.stage_at, (j.stage = 'queued')::int as rank from jobs j
  where (j.stage = 'queued' and j.attempt > 0 and not exists (select 1 from turns t where t.job = j.id and t.attempt = j.attempt))
     or (j.stage = 'waiting' and exists (select 1 from events e where e.idempotency_key = 'answer:' || j.id || ':' || (j.question->>'id'))
         and not exists (select 1 from turns t where t.job = j.id and t.attempt = j.attempt and t.state in ('pending', 'running'))))`;

export async function jobsAhead(db: Queryable, job: JobId): Promise<number> {
  const { rows } = await db.execute<{ n: number }>(sql`
    with ${waitingForSlot}, me_waiting as (select rank, stage_at, id from waiting where id = ${job})
    select count(*)::int as n from waiting older join me_waiting me on (older.rank, older.stage_at, older.id) < (me.rank, me.stage_at, me.id)`);
  const olderWaiters = rows[0]?.n ?? 0;
  return (await otherLiveJobs(db, job)) + olderWaiters;
}

export async function jobsWaitingForSlot(db: Queryable, max: number): Promise<JobId[]> {
  const free = max - (await otherLiveJobs(db, null));
  if (free <= 0) return [];
  const { rows } = await db.execute<{ id: JobId }>(sql`with ${waitingForSlot} select id from waiting order by rank, stage_at, id limit ${free}`);
  return rows.map((r) => r.id);
}

export async function kickWaitingJobs(db: Queryable, tasks: TaskStarter, max: number, slotFreedOrRefused: TurnId | JobId): Promise<void> {
  for (const waiting of await jobsWaitingForSlot(db, max)) await kickJob(tasks, waiting, { cause: "slot", id: slotFreedOrRefused });
}

/** origin/main's turn.requested schema is strict and has neither field, so a start turn with no resume leaves both out. */
const phaseOneReadable = (cause: TurnCause, resume: { sessionId: string } | null) => ({
  ...(cause.kind === "start" ? {} : { cause }),
  ...(resume ? { resume: { session_id: resume.sessionId } } : {}),
});

const CAPACITY_LOCK = sql`select pg_advisory_xact_lock(hashtext('factory:turn-capacity'))`;

export async function requestTurn(tx: Tx, at: AttemptAt, request: TurnRequest, max: number): Promise<TurnRequestResult> {
  await tx.execute(CAPACITY_LOCK);
  const job = at.job.id;
  if (causeOrigin(request.cause) === "factory" && (await rowHeldByDriver(tx, job))) return { kind: "conflict" };
  const attempt = at.attempt.n;
  const stream = attemptStream(job, attempt);
  const facts = await readStream(tx, stream, 0, 10_000);
  const requested: { turn: TurnId; n: number; cause: string }[] = [];
  const outcomes = new Map<TurnId, TurnOutcome>();
  const openCommands = new Set<CommandId>();
  for (const fact of facts) {
    if (fact.type === commandRequested.type) openCommands.add(commandRequested.payload.parse(fact.payload).id);
    else if (fact.type === commandEnded.type) openCommands.delete(commandEnded.payload.parse(fact.payload).id);
    else if (fact.type === turnRequested.type) {
      const { turn_id, n, cause = { kind: "start" } } = turnRequested.payload.parse(fact.payload);
      requested.push({ turn: turn_id, n, cause: causeKey(cause) });
    } else if (fact.type === turnEnded.type) {
      const { turn_id, outcome } = turnEnded.payload.parse(fact.payload);
      outcomes.set(turn_id, outcome);
    }
  }

  const key = causeKey(request.cause);
  const prior = requested.find((t) => t.cause === key);
  if (prior) return { kind: "already", turn: prior.turn };
  const [command] = openCommands;
  if (command) return { kind: "busy", command };
  const blocksNextTurn = async (turn: TurnId) => {
    const outcome = outcomes.get(turn);
    const pr = prStateOf(facts, turn);
    if (!outcome || pr === "in_flight") return true;
    return outcome === "done" && pr === "none" && turnOpensPr({ lastReport: await lastReport(tx, turn) });
  };
  const latest = requested.at(-1);
  if (latest && (await blocksNextTurn(latest.turn))) return { kind: "busy", turn: latest.turn };
  if ((await jobsAhead(tx, job)) >= max) {
    await wakeJob(tx, job);
    return { kind: "no_slot" };
  }
  if ((facts.at(-1)?.streamVersion ?? 0) !== at.attempt.version) return { kind: "conflict" };

  const n = Math.max(0, ...requested.map((t) => t.n)) + 1;
  const turn = turnIdOf(job, attempt, n);
  const resume = request.resume === "previous" ? await latestSession(tx, job, attempt) : request.resume;
  const payload = {
    turn_id: turn,
    n,
    kind: request.kind,
    prompt: request.prompt,
    model: request.model,
    ...phaseOneReadable(request.cause, resume),
  };
  try {
    return await tx.transaction(async (sp) => {
      const [row] = await insertEvents(sp, stream, [{ type: turnRequested, source: "factory", payload, idempotencyKey: `turn-requested:${job}#${attempt}:${key}` }], {
        expectedVersion: at.attempt.version,
      });
      if (!row?.inserted) return { kind: "already", turn: turnRequested.payload.parse(row?.payload).turn_id } as const;
      if (request.move && (await moveStage(sp, job, { ...request.move, at: row.createdAt })).outcome !== "apply") throw new MoveNotApplied();
      await wakeJob(sp, job);
      return { kind: "requested", turn, n, resume } as const;
    });
  } catch (error) {
    if (error instanceof MoveNotApplied || (error instanceof VersionConflict && error.stream === stream)) return { kind: "conflict" };
    throw error;
  }
}

class MoveNotApplied extends Error {}

async function rowHeldByDriver(tx: Tx, job: JobId): Promise<boolean> {
  const [row] = await tx.select({ driver: jobs.driver }).from(jobs).where(eq(jobs.id, job)).for("update");
  return row?.driver != null;
}

async function lastReport(tx: Tx, turn: TurnId): Promise<Stage | null> {
  const [row] = await tx
    .select({ payload: events.payload })
    .from(events)
    .where(and(eq(events.stream, turnStream(turn)), eq(events.type, stageReported.type)))
    .orderBy(desc(events.streamVersion))
    .limit(1);
  return row ? stageReported.payload.parse(row.payload).stage : null;
}

async function latestSession(tx: Tx, job: JobId, attempt: AttemptNumber): Promise<{ sessionId: string } | null> {
  const [row] = await tx
    .select({ sessionId: turns.sessionId })
    .from(turns)
    .where(and(eq(turns.job, job), eq(turns.attempt, attempt), isNotNull(turns.sessionId)))
    .orderBy(desc(turns.n))
    .limit(1);
  return row?.sessionId ? { sessionId: row.sessionId } : null;
}

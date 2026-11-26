import { type AttemptNumber, causeKey, type JobId, type Stage, type TurnCause, type TurnId, type TurnKind, type TurnOutcome, turnOpensPr } from "@factory/core";
import { stageReported, turnEnded, turnRequested } from "@factory/events";
import { and, desc, eq, isNotNull, sql } from "drizzle-orm";
import { turnIdOf } from "./jobs";
import type { Queryable, Tx } from "./pool";
import { prStateOf } from "./pr";
import { readStream } from "./read";
import { events, turns } from "./schema";
import { insertEvents, VersionConflict } from "./store";
import { attemptStream, turnStream } from "./streams";
import { wakeJob } from "./wakes";

export interface TurnRequest {
  kind: TurnKind;
  cause: TurnCause;
  prompt: string;
  model: string | null;
  resume: "previous" | { sessionId: string };
}

export interface AttemptAt {
  job: { id: JobId };
  attempt: { n: AttemptNumber; version: number };
}

export type TurnRequestResult =
  | { kind: "requested"; turn: TurnId; n: number; resume: { sessionId: string } | null }
  | { kind: "already"; turn: TurnId }
  | { kind: "busy"; turn: TurnId }
  | { kind: "no_slot" }
  | { kind: "conflict" };

/**
 * Jobs other than `except` that hold a slot: a running turn, or a pending one on a job that is not terminal.
 * A pending turn on a failed or merged job never starts, so it must not hold a slot forever.
 */
export async function otherLiveJobs(db: Queryable, except: JobId | null): Promise<number> {
  const { rows } = await db.execute<{ n: number }>(sql`
    select count(distinct t.job)::int as n from turns t join jobs j on j.id = t.job
    where (t.state = 'running' or (t.state = 'pending' and j.stage not in ('failed', 'merged'))) and t.job is distinct from ${except}::text`);
  return rows[0]?.n ?? 0;
}

/** Claimed jobs with no turn on their attempt, oldest claim first, as many as there are free slots. */
export async function jobsWaitingForSlot(db: Queryable, max: number): Promise<JobId[]> {
  const free = max - (await otherLiveJobs(db, null));
  if (free <= 0) return [];
  const { rows } = await db.execute<{ id: JobId }>(sql`
    select j.id from jobs j
    where j.stage = 'queued' and j.attempt > 0 and not exists (select 1 from turns t where t.job = j.id and t.attempt = j.attempt)
    order by j.stage_at, j.id limit ${free}`);
  return rows.map((r) => r.id);
}

const CAPACITY_LOCK = sql`select pg_advisory_xact_lock(hashtext('factory:turn-capacity'))`;

/**
 * The only writer of turn.requested. Every request in the factory serializes on one transaction lock, so the slot count is exact.
 * A start turn with no resume is written in the Phase 1 shape, without cause or resume, which older builds' strict schema still reads.
 */
export async function requestTurn(tx: Tx, at: AttemptAt, request: TurnRequest, max: number): Promise<TurnRequestResult> {
  await tx.execute(CAPACITY_LOCK);
  const job = at.job.id;
  const attempt = at.attempt.n;
  const stream = attemptStream(job, attempt);
  const facts = await readStream(tx, stream, 0, 10_000);
  const requested: { turn: TurnId; n: number; cause: string }[] = [];
  const outcomes = new Map<TurnId, TurnOutcome>();
  for (const fact of facts) {
    if (fact.type === turnRequested.type) {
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
  const blocksNextTurn = async (turn: TurnId) => {
    const outcome = outcomes.get(turn);
    const pr = prStateOf(facts, turn);
    if (!outcome || pr === "in_flight") return true;
    return outcome === "done" && pr === "none" && turnOpensPr({ lastReport: await lastReport(tx, turn) });
  };
  const latest = requested.at(-1);
  if (latest && (await blocksNextTurn(latest.turn))) return { kind: "busy", turn: latest.turn };
  if ((await otherLiveJobs(tx, job)) >= max) return { kind: "no_slot" };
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
    ...(request.cause.kind === "start" ? {} : { cause: request.cause }),
    ...(resume ? { resume: { session_id: resume.sessionId } } : {}),
  };
  try {
    const [row] = await insertEvents(tx, stream, [{ type: turnRequested, source: "factory", payload, idempotencyKey: `turn-requested:${job}#${attempt}:${key}` }], {
      expectedVersion: at.attempt.version,
    });
    if (!row?.inserted) return { kind: "already", turn: turnRequested.payload.parse(row?.payload).turn_id };
    await wakeJob(tx, job);
  } catch (error) {
    if (error instanceof VersionConflict && error.stream === stream) return { kind: "conflict" };
    throw error;
  }
  return { kind: "requested", turn, n, resume };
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

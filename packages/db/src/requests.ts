import { type AttemptNumber, causeKey, type JobId, type Stage, type TurnCause, type TurnId, type TurnKind, type TurnOutcome, turnOpensPr } from "@factory/core";
import { prDispatched, prFailed, prOpened, prPushing, stageReported, turnEnded, turnRequested } from "@factory/events";
import { and, desc, eq, isNotNull } from "drizzle-orm";
import { turnIdOf } from "./jobs";
import type { Tx } from "./pool";
import { readStream } from "./read";
import { events, turns } from "./schema";
import { append, VersionConflict } from "./store";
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
  | { kind: "conflict" };

export async function requestTurn(tx: Tx, at: AttemptAt, request: TurnRequest): Promise<TurnRequestResult> {
  const job = at.job.id;
  const attempt = at.attempt.n;
  const stream = attemptStream(job, attempt);
  const facts = await readStream(tx, stream, 0, 10_000);
  const requested: { turn: TurnId; n: number; cause: string }[] = [];
  const outcomes = new Map<TurnId, TurnOutcome>();
  const pr = new Map<TurnId, "in_flight" | "failed" | "opened">();
  // openPr starts before its pr.dispatched is recorded, so a fast run's pr.opened can come first.
  const inFlight = (turn: TurnId) => {
    if (pr.get(turn) !== "opened") pr.set(turn, "in_flight");
  };
  for (const fact of facts) {
    if (fact.type === turnRequested.type) {
      const { turn_id, n, cause = { kind: "start" } } = turnRequested.payload.parse(fact.payload);
      requested.push({ turn: turn_id, n, cause: causeKey(cause) });
    } else if (fact.type === turnEnded.type) {
      const { turn_id, outcome } = turnEnded.payload.parse(fact.payload);
      outcomes.set(turn_id, outcome);
    } else if (fact.type === prDispatched.type) inFlight(prDispatched.payload.parse(fact.payload).turn_id);
    else if (fact.type === prPushing.type) inFlight(prPushing.payload.parse(fact.payload).turn_id);
    else if (fact.type === prOpened.type) pr.set(prOpened.payload.parse(fact.payload).turn_id, "opened");
    else if (fact.type === prFailed.type) pr.set(prFailed.payload.parse(fact.payload).turn_id, "failed");
  }

  const key = causeKey(request.cause);
  const prior = requested.find((t) => t.cause === key);
  if (prior) return { kind: "already", turn: prior.turn };
  const blocksNextTurn = async (turn: TurnId) => {
    const outcome = outcomes.get(turn);
    if (!outcome || pr.get(turn) === "in_flight") return true;
    return outcome === "done" && !pr.has(turn) && turnOpensPr({ lastReport: await lastReport(tx, turn) });
  };
  const latest = requested.at(-1);
  if (latest && (await blocksNextTurn(latest.turn))) return { kind: "busy", turn: latest.turn };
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
    cause: request.cause,
    resume: resume ? { session_id: resume.sessionId } : null,
  };
  try {
    const [row] = await append(tx, stream, [{ type: turnRequested, source: "factory", payload, idempotencyKey: `turn-requested:${job}#${attempt}:${key}` }], {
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

import { type AttemptNumber, causeKey, type JobId, type TurnCause, type TurnId, type TurnKind } from "@factory/core";
import { prDispatched, prFailed, prOpened, turnEnded, turnRequested } from "@factory/events";
import { and, desc, eq, isNotNull } from "drizzle-orm";
import { turnIdOf } from "./jobs";
import type { Tx } from "./pool";
import { readStream } from "./read";
import { turns } from "./schema";
import { append, VersionConflict } from "./store";
import { attemptStream } from "./streams";

export interface TurnRequest {
  kind: TurnKind;
  cause: TurnCause;
  prompt: string;
  model: string | null;
  /** "previous" freezes the latest earlier session of the attempt. An explicit id is only for the breakResume check. */
  resume: "previous" | { sessionId: string };
}

/** The attempt as the caller loaded it. `version` is the attempt stream head the request is fenced on. */
export interface AttemptAt {
  job: { id: JobId };
  attempt: { n: AttemptNumber; version: number };
}

export type TurnRequestResult =
  | { kind: "requested"; turn: TurnId; n: number; resume: { sessionId: string } | null }
  | { kind: "already"; turn: TurnId }
  | { kind: "busy"; turn: TurnId }
  | { kind: "conflict" };

/**
 * The only writer of turn.requested after turn 1. In the caller's transaction:
 *   the cause already produced a turn on this attempt → "already"
 *   a turn is pending or running, or its openPr is    → "busy"
 *   dispatched and unsettled (it reads the workspace)
 *   the attempt stream moved past `version`           → "conflict"; reload and ask again
 * Otherwise it appends turn n + 1, keyed by cause, with the resumed session frozen into the fact.
 */
export async function requestTurn(tx: Tx, at: AttemptAt, request: TurnRequest): Promise<TurnRequestResult> {
  const job = at.job.id;
  const attempt = at.attempt.n;
  const stream = attemptStream(job, attempt);
  const facts = await readStream(tx, stream, 0, 10_000);
  const requested: { turn: TurnId; n: number; cause: string }[] = [];
  const ended = new Set<TurnId>();
  const prInFlight = new Set<TurnId>();
  for (const fact of facts) {
    if (fact.type === turnRequested.type) {
      const { turn_id, n, cause = { kind: "start" } } = turnRequested.payload.parse(fact.payload);
      requested.push({ turn: turn_id, n, cause: causeKey(cause) });
    } else if (fact.type === turnEnded.type) ended.add(turnEnded.payload.parse(fact.payload).turn_id);
    else if (fact.type === prDispatched.type) prInFlight.add(prDispatched.payload.parse(fact.payload).turn_id);
    else if (fact.type === prOpened.type) prInFlight.delete(prOpened.payload.parse(fact.payload).turn_id);
    else if (fact.type === prFailed.type) prInFlight.delete(prFailed.payload.parse(fact.payload).turn_id);
  }

  const key = causeKey(request.cause);
  const prior = requested.find((t) => t.cause === key);
  if (prior) return { kind: "already", turn: prior.turn };
  const live = requested.find((t) => !ended.has(t.turn) || prInFlight.has(t.turn));
  if (live) return { kind: "busy", turn: live.turn };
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
  } catch (error) {
    if (error instanceof VersionConflict && error.stream === stream) return { kind: "conflict" };
    throw error;
  }
  return { kind: "requested", turn, n, resume };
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

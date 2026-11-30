import { type ActorId, type Answer, AttemptNumber, MAX_ATTEMPTS, mergeIdOf, type ControlReason, type ControlRequest, controlIdOf, type JobId, jobActions, type QuestionId, type Stage, STEER_STAGES, stopKey, type Principal, type TaskStarter, type TurnId } from "@factory/core";
import { answerRecorded, attemptIfLater, attemptRetryRequested, controlRequested, mergeApproved, prRetryRequested, revertRetryRequested } from "@factory/events";
import { and, eq, sql } from "drizzle-orm";
import { type PrRetryBlock, prRetryBlock } from "./dispatch";
import type { Db } from "./pool";
import { stopRequested } from "./pr";
import { questionOf } from "./question";
import { events, jobs, merges } from "./schema";
import { insertEvents, isDeadlock, type NewEvent, VersionConflict } from "./store";
import { jobStream } from "./streams";
import { turnHome, UnknownTurn } from "./turns";
import { hintJob, kickJob, wakeJob } from "./wakes";

export type ControlIntent =
  | { kind: "steer"; text: string; requestId: string }
  | { kind: "interrupt"; requestId: string }
  | { kind: "stop"; requestId: string; reason: "owner" }
  | { kind: "stop"; requestId: null; reason: Extract<ControlReason, "pr_closed"> };

export function controlIntent(request: ControlRequest): ControlIntent {
  switch (request.action) {
    case "message":
      return { kind: "steer", text: request.text, requestId: request.requestId };
    case "interrupt":
      return { kind: "interrupt", requestId: request.requestId };
    case "stop":
      return { kind: "stop", requestId: request.requestId, reason: "owner" };
  }
}

export type Intent =
  | { kind: "retry_pr"; turn: TurnId; requestId: string }
  | { kind: "answer"; questionId: QuestionId; option: number | null; text: string; requestId: string }
  | { kind: "approve_merge"; headSha: string; requestId: string }
  | { kind: "retry_revert"; requestId: string }
  | { kind: "retry_job"; from: AttemptNumber; note: string | null; requestId: string }
  | ControlIntent;

export type IntentRefusal =
  | { refusal: "job_unknown" }
  | { refusal: "not_allowed"; block: PrRetryBlock }
  | { refusal: "not_allowed"; merge: "not_offered" | "head_moved" }
  | { refusal: "not_allowed"; revert: "not_offered" | "already_retried" }
  | { refusal: "question_closed" }
  | { refusal: "not_an_option" }
  | { refusal: "already_answered"; answer: Answer }
  | { refusal: "no_control"; stage: Stage }
  | { refusal: "already_stopped" }
  | { refusal: "not_failed"; stage: Stage }
  | { refusal: "stale_attempt"; attempt: number }
  | { refusal: "too_many_attempts" }
  | { refusal: "retry_open"; note: string | null };

export type IntentResult = { ok: true; intent: string } | ({ ok: false } & IntentRefusal);

export type IntentState = { ok: true; intent: string; kicked: boolean } | ({ ok: false } & IntentRefusal);

const MAX_TRIES = 3;

export function recordIntent(db: Db, by: ActorId, job: JobId, intent: Intent): Promise<IntentResult> {
  switch (intent.kind) {
    case "answer":
      return recordAnswer(db, by, job, intent);
    case "retry_pr":
      return recordPrRetry(db, by, job, intent);
    case "approve_merge":
      return recordApproval(db, by, job, intent);
    case "retry_revert":
      return recordRevertRetry(db, by, job, intent);
    case "retry_job":
      return recordJobRetry(db, by, job, intent);
    case "steer":
    case "interrupt":
    case "stop":
      return recordControl(db, by, job, intent);
  }
}

/** A waiting job is answered through its question, and a terminal one has nothing to steer or stop. */
const CONTROLLABLE: { readonly [K in ControlIntent["kind"]]: ReadonlySet<Stage> } = {
  steer: STEER_STAGES,
  interrupt: STEER_STAGES,
  stop: new Set([...STEER_STAGES, "waiting"]),
};

async function recordControl(db: Db, by: ActorId, job: JobId, intent: ControlIntent): Promise<IntentResult> {
  return withRetries(() =>
    db.transaction(async (tx): Promise<IntentResult> => {
      const [row] = await tx.select({ stage: jobs.stage, attempt: jobs.attempt }).from(jobs).where(eq(jobs.id, job)).for("update");
      if (!row) return { ok: false, refusal: "job_unknown" };
      const attempt = AttemptNumber.parse(row.attempt);
      const key = intent.kind === "stop" ? stopKey(job, attempt) : `control:${job}:${intent.requestId}`;
      const [first] = await tx.select({ key: events.idempotencyKey }).from(events).where(eq(events.idempotencyKey, key));
      if (first) return { ok: true, intent: key };
      if (intent.kind !== "stop") {
        const [stopped] = await tx.select({ key: events.idempotencyKey }).from(events).where(eq(events.idempotencyKey, stopKey(job, attempt)));
        if (stopped) return { ok: false, refusal: "already_stopped" };
      }
      if (!CONTROLLABLE[intent.kind].has(row.stage)) return { ok: false, refusal: "no_control", stage: row.stage };
      // Read after the row lock, not now()'s transaction start, so id order is the order the controls commit in.
      const { rows } = await tx.execute<{ now: Date | string }>(sql`select clock_timestamp() as now`);
      const recordedAt = new Date(rows[0]!.now);
      const reason: ControlReason = intent.kind === "stop" ? intent.reason : "owner";
      const fileKind = reason === "pr_closed" ? "interrupt" : intent.kind;
      const event: NewEvent = {
        type: controlRequested,
        source: reason === "pr_closed" ? "factory" : "web",
        payload: {
          control_id: controlIdOf(fileKind, recordedAt, intent.requestId ?? key),
          kind: intent.kind,
          text: intent.kind === "steer" ? intent.text : null,
          reason,
          by,
          request_id: intent.requestId,
          attempt: attemptIfLater(attempt),
        },
        idempotencyKey: key,
      };
      await insertEvents(tx, jobStream(job), [event]);
      await wakeJob(tx, job);
      return { ok: true, intent: key };
    }),
  );
}

async function recordApproval(db: Db, by: ActorId, job: JobId, intent: Extract<Intent, { kind: "approve_merge" }>): Promise<IntentResult> {
  const key = `approve:${job}:${intent.requestId}`;
  return withRetries(() =>
    db.transaction(async (tx): Promise<IntentResult> => {
      const [row] = await tx
        .select({ stage: jobs.stage, attempt: jobs.attempt, prState: jobs.prState, decision: jobs.decision, merging: jobs.merging, stopped: jobs.stopRequestedAt })
        .from(jobs)
        .where(eq(jobs.id, job))
        .for("update");
      if (!row) return { ok: false, refusal: "job_unknown" };
      const [first] = await tx.select({ key: events.idempotencyKey }).from(events).where(eq(events.idempotencyKey, key));
      if (first) return { ok: true, intent: key };
      if (row.stopped) return { ok: false, refusal: "already_stopped" };
      const offer = jobActions({ stage: row.stage, stopRequested: false, prState: row.prState, decision: row.decision, merging: row.merging, watch: null }).merge;
      if (!offer) return { ok: false, refusal: "not_allowed", merge: "not_offered" };
      if (offer.headSha !== intent.headSha) return { ok: false, refusal: "not_allowed", merge: "head_moved" };
      const event: NewEvent = { type: mergeApproved, source: "web", payload: { attempt: row.attempt, head_sha: intent.headSha, by, request_id: intent.requestId }, idempotencyKey: key };
      await insertEvents(tx, jobStream(job), [event]);
      // A hint, not a wake: a run that read the PR before the press reads it again, so the PUT follows a read taken after it.
      await hintJob(tx, job);
      return { ok: true, intent: key };
    }),
  );
}

async function recordRevertRetry(db: Db, by: ActorId, job: JobId, intent: Extract<Intent, { kind: "retry_revert" }>): Promise<IntentResult> {
  return withRetries(() =>
    db.transaction(async (tx): Promise<IntentResult> => {
      const [row] = await tx.select({ attempt: jobs.attempt }).from(jobs).where(eq(jobs.id, job)).for("update");
      if (!row) return { ok: false, refusal: "job_unknown" };
      const mergeId = mergeIdOf(job, row.attempt);
      const key = `revert-retry:${mergeId}`;
      const [first] = await tx.select({ requestId: sql<string>`${events.payload}->>'request_id'` }).from(events).where(eq(events.idempotencyKey, key));
      if (first) return first.requestId === intent.requestId ? { ok: true, intent: key } : { ok: false, refusal: "not_allowed", revert: "already_retried" };
      const [merge] = await tx.select({ state: merges.watchState, via: merges.via }).from(merges).where(and(eq(merges.job, job), eq(merges.attempt, row.attempt)));
      if (merge?.via !== "factory" || merge.state !== "revert_failed") return { ok: false, refusal: "not_allowed", revert: "not_offered" };
      const event: NewEvent = { type: revertRetryRequested, source: "web", payload: { merge_id: mergeId, by, request_id: intent.requestId }, idempotencyKey: key };
      await insertEvents(tx, jobStream(job), [event]);
      await wakeJob(tx, job);
      return { ok: true, intent: key };
    }),
  );
}

/** One open request per failed attempt. The reactor starts the attempt: web never does, so none starts beside a live effect. */
async function recordJobRetry(db: Db, by: ActorId, job: JobId, intent: Extract<Intent, { kind: "retry_job" }>): Promise<IntentResult> {
  const key = `retry-job:${job}#${intent.from}:${intent.requestId}`;
  return withRetries(() =>
    db.transaction(async (tx): Promise<IntentResult> => {
      const [row] = await tx.select({ stage: jobs.stage, attempt: jobs.attempt, retry: jobs.retry }).from(jobs).where(eq(jobs.id, job)).for("update");
      if (!row) return { ok: false, refusal: "job_unknown" };
      const [first] = await tx.select({ key: events.idempotencyKey }).from(events).where(eq(events.idempotencyKey, key));
      if (first) return { ok: true, intent: key };
      if (row.attempt !== intent.from) return { ok: false, refusal: "stale_attempt", attempt: row.attempt };
      if (row.stage !== "failed") return { ok: false, refusal: "not_failed", stage: row.stage };
      if (row.attempt >= MAX_ATTEMPTS) return { ok: false, refusal: "too_many_attempts" };
      if (row.retry) return { ok: false, refusal: "retry_open", note: row.retry.note };
      const event: NewEvent = { type: attemptRetryRequested, source: "web", payload: { from: intent.from, note: intent.note, by, request_id: intent.requestId }, idempotencyKey: key };
      await insertEvents(tx, jobStream(job), [event]);
      await wakeJob(tx, job);
      return { ok: true, intent: key };
    }),
  );
}

async function recordPrRetry(db: Db, by: ActorId, job: JobId, intent: Extract<Intent, { kind: "retry_pr" }>): Promise<IntentResult> {
  const home = await turnHome(db, intent.turn).catch((error: unknown) => (error instanceof UnknownTurn ? null : Promise.reject(error)));
  if (home?.job !== job) return { ok: false, refusal: "job_unknown" };
  const block = await prRetryBlock(db, intent.turn);
  if (block) return { ok: false, refusal: "not_allowed", block };
  if (await stopRequested(db, job)) return { ok: false, refusal: "already_stopped" };

  const key = `retry-pr:${job}:${intent.requestId}`;
  const event = { type: prRetryRequested, source: "web", payload: { turn_id: intent.turn, by, request_id: intent.requestId }, idempotencyKey: key };
  return withRetries(async () => {
    await db.transaction(async (tx) => {
      const [row] = await insertEvents(tx, jobStream(job), [event]);
      if (row?.inserted) await wakeJob(tx, job);
    });
    return { ok: true, intent: key };
  });
}

async function recordAnswer(db: Db, by: ActorId, job: JobId, intent: Extract<Intent, { kind: "answer" }>): Promise<IntentResult> {
  const key = `answer:${job}:${intent.questionId}`;
  const event: NewEvent = {
    type: answerRecorded,
    source: "web",
    payload: { question_id: intent.questionId, option: intent.option, text: intent.text, by, request_id: intent.requestId },
    idempotencyKey: key,
  };
  return withRetries(() =>
    db.transaction(async (tx): Promise<IntentResult> => {
      const [row] = await tx.select({ stage: jobs.stage, question: jobs.question }).from(jobs).where(eq(jobs.id, job)).for("update");
      if (!row) return { ok: false, refusal: "job_unknown" };
      const [first] = await tx.select({ payload: events.payload }).from(events).where(eq(events.idempotencyKey, key));
      if (first) {
        const { question_id, option, text, by: answeredBy } = answerRecorded.payload.parse(first.payload);
        return { ok: false, refusal: "already_answered", answer: { questionId: question_id, option, text, by: answeredBy } };
      }
      const open = row.stage === "waiting" ? questionOf(row.question) : null;
      if (open?.id !== intent.questionId) return { ok: false, refusal: "question_closed" };
      if (intent.option !== null && intent.option >= open.options.length) return { ok: false, refusal: "not_an_option" };
      await insertEvents(tx, jobStream(job), [event]);
      await wakeJob(tx, job);
      return { ok: true, intent: key };
    }),
  );
}

async function withRetries(attempt: () => Promise<IntentResult>): Promise<IntentResult> {
  for (let tries = 1; ; tries++) {
    try {
      return await attempt();
    } catch (error) {
      if (!(error instanceof VersionConflict || isDeadlock(error)) || tries >= MAX_TRIES) throw error;
    }
  }
}

export async function submitIntent(db: Db, tasks: () => Promise<TaskStarter>, me: Principal, job: JobId, intent: Intent): Promise<IntentState> {
  const recorded = await recordIntent(db, me.actor, job, intent);
  if (!recorded.ok) return recorded;
  const starter = await Promise.resolve().then(tasks).catch(() => null);
  const kicked = starter ? await kickJob(starter, job, { cause: "intent", id: intent.requestId ?? recorded.intent }) : null;
  return { ...recorded, kicked: kicked !== null };
}

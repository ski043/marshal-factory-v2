import { type Actor, type ActorId, type Answer, AttemptNumber, type BoardRow, boardCard, mergeIdOf, type ControlReason, type ControlRequest, controlIdOf, type ItemKey, type JobActions, type JobId, jobActions, type QuestionId, type Stage, STEER_STAGES, stopKey, type TaskStarter, type TurnId } from "@factory/core";
import { answerRecorded, attemptIfLater, attemptRetryRequested, attentionDismissed, controlRequested, mergeApproved, prRetryRequested, revertRetryRequested } from "@factory/events";
import { eq, sql } from "drizzle-orm";
import { loadBoardRow } from "./board";
import { type PrRetryBlock, prRetryBlock } from "./dispatch";
import type { Db, Tx } from "./pool";
import { stopRequested } from "./pr";
import { questionOf } from "./question";
import { events, jobs } from "./schema";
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
  | { kind: "dismiss"; itemKey: ItemKey; requestId: string }
  | ControlIntent;

export type IntentRefusal =
  | { refusal: "job_unknown" }
  | { refusal: "role" }
  | { refusal: "not_allowed"; block: PrRetryBlock }
  | { refusal: "not_allowed"; merge: "not_offered" | "head_moved" }
  | { refusal: "not_allowed"; revert: "not_offered" | "already_retried" }
  | { refusal: "not_allowed"; dismiss: "not_offered" }
  | { refusal: "item_changed" }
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

export function recordIntent(db: Db, me: Actor, job: JobId, intent: Intent): Promise<IntentResult> {
  switch (intent.kind) {
    case "answer":
      return recordAnswer(db, me.actor, job, intent);
    case "retry_pr":
      return recordPrRetry(db, me.actor, job, intent);
    case "approve_merge":
      return recordApproval(db, me, job, intent);
    case "retry_revert":
      return recordRevertRetry(db, me, job, intent);
    case "retry_job":
      return recordJobRetry(db, me, job, intent);
    case "dismiss":
      return recordDismiss(db, me, job, intent);
    case "steer":
    case "interrupt":
    case "stop":
      return recordControl(db, me, job, intent);
  }
}

/** Locks the jobs row, then asks jobActions over the card the board shows, so a refused intent names the reason the page shows. */
async function gate(tx: Tx, job: JobId, me: Actor): Promise<{ row: BoardRow; can: JobActions } | null> {
  const [locked] = await tx.select({ id: jobs.id }).from(jobs).where(eq(jobs.id, job)).for("update");
  const row = locked ? await loadBoardRow(tx, job) : null;
  return row ? { row, can: jobActions(boardCard(row).acts, me) } : null;
}

/** A waiting job is answered through its question, and a terminal one has nothing to interrupt or stop. Steer asks jobActions. */
const CONTROLLABLE: { readonly [K in Exclude<ControlIntent["kind"], "steer">]: ReadonlySet<Stage> } = {
  interrupt: STEER_STAGES,
  stop: new Set([...STEER_STAGES, "waiting"]),
};

function steerRefusal(no: Exclude<JobActions["steer"], true>["no"], row: BoardRow): IntentResult {
  switch (no) {
    case "role":
      return { ok: false, refusal: "role" };
    case "stopping":
      return { ok: false, refusal: "already_stopped" };
    case "no_control":
      return { ok: false, refusal: "no_control", stage: row.stage };
  }
}

async function recordControl(db: Db, me: Actor, job: JobId, intent: ControlIntent): Promise<IntentResult> {
  return withRetries(() =>
    db.transaction(async (tx): Promise<IntentResult> => {
      const gated = await gate(tx, job, me);
      if (!gated) return { ok: false, refusal: "job_unknown" };
      const { row, can } = gated;
      const attempt = AttemptNumber.parse(row.attempt);
      const key = intent.kind === "stop" ? stopKey(job, attempt) : `control:${job}:${intent.requestId}`;
      const [first] = await tx.select({ key: events.idempotencyKey }).from(events).where(eq(events.idempotencyKey, key));
      if (first) return { ok: true, intent: key };
      if (intent.kind === "steer") {
        if (can.steer !== true) return steerRefusal(can.steer.no, row);
      } else {
        if (intent.kind === "interrupt" && row.stopRequested) return { ok: false, refusal: "already_stopped" };
        if (!CONTROLLABLE[intent.kind].has(row.stage)) return { ok: false, refusal: "no_control", stage: row.stage };
      }
      const by: ActorId = me.actor;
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

async function recordApproval(db: Db, me: Actor, job: JobId, intent: Extract<Intent, { kind: "approve_merge" }>): Promise<IntentResult> {
  const key = `approve:${job}:${intent.requestId}`;
  return withRetries(() =>
    db.transaction(async (tx): Promise<IntentResult> => {
      const gated = await gate(tx, job, me);
      if (!gated) return { ok: false, refusal: "job_unknown" };
      const [first] = await tx.select({ key: events.idempotencyKey }).from(events).where(eq(events.idempotencyKey, key));
      if (first) return { ok: true, intent: key };
      const offer = gated.can.merge;
      if ("no" in offer) {
        if (offer.no === "role") return { ok: false, refusal: "role" };
        return offer.no === "stopping" ? { ok: false, refusal: "already_stopped" } : { ok: false, refusal: "not_allowed", merge: "not_offered" };
      }
      if (offer.headSha !== intent.headSha) return { ok: false, refusal: "not_allowed", merge: "head_moved" };
      const event: NewEvent = { type: mergeApproved, source: "web", payload: { attempt: gated.row.attempt, head_sha: intent.headSha, by: me.actor, request_id: intent.requestId }, idempotencyKey: key };
      await insertEvents(tx, jobStream(job), [event]);
      // A hint, not a wake: a run that read the PR before the press reads it again, so the PUT follows a read taken after it.
      await hintJob(tx, job);
      return { ok: true, intent: key };
    }),
  );
}

async function recordRevertRetry(db: Db, me: Actor, job: JobId, intent: Extract<Intent, { kind: "retry_revert" }>): Promise<IntentResult> {
  return withRetries(() =>
    db.transaction(async (tx): Promise<IntentResult> => {
      const gated = await gate(tx, job, me);
      if (!gated) return { ok: false, refusal: "job_unknown" };
      const mergeId = mergeIdOf(job, gated.row.attempt);
      const key = `revert-retry:${mergeId}`;
      const [first] = await tx.select({ requestId: sql<string>`${events.payload}->>'request_id'` }).from(events).where(eq(events.idempotencyKey, key));
      if (first) return first.requestId === intent.requestId ? { ok: true, intent: key } : { ok: false, refusal: "not_allowed", revert: "already_retried" };
      const offer = gated.can.retryRevert;
      if (offer !== true) return offer.no === "role" ? { ok: false, refusal: "role" } : { ok: false, refusal: "not_allowed", revert: "not_offered" };
      const event: NewEvent = { type: revertRetryRequested, source: "web", payload: { merge_id: mergeId, by: me.actor, request_id: intent.requestId }, idempotencyKey: key };
      await insertEvents(tx, jobStream(job), [event]);
      await wakeJob(tx, job);
      return { ok: true, intent: key };
    }),
  );
}

async function recordJobRetry(db: Db, me: Actor, job: JobId, intent: Extract<Intent, { kind: "retry_job" }>): Promise<IntentResult> {
  const key = `retry-job:${job}#${intent.from}:${intent.requestId}`;
  return withRetries(() =>
    db.transaction(async (tx): Promise<IntentResult> => {
      const gated = await gate(tx, job, me);
      if (!gated) return { ok: false, refusal: "job_unknown" };
      const { row, can } = gated;
      const [first] = await tx.select({ key: events.idempotencyKey }).from(events).where(eq(events.idempotencyKey, key));
      if (first) return { ok: true, intent: key };
      if (row.attempt !== intent.from) return { ok: false, refusal: "stale_attempt", attempt: row.attempt };
      if (can.retryJob !== true) return retryJobRefusal(can.retryJob.no, row);
      const event: NewEvent = { type: attemptRetryRequested, source: "web", payload: { from: intent.from, note: intent.note, by: me.actor, request_id: intent.requestId }, idempotencyKey: key };
      await insertEvents(tx, jobStream(job), [event]);
      await wakeJob(tx, job);
      return { ok: true, intent: key };
    }),
  );
}

/** A key that is not the card's current item was read off an item that has since changed, so it hides nothing. */
async function recordDismiss(db: Db, me: Actor, job: JobId, intent: Extract<Intent, { kind: "dismiss" }>): Promise<IntentResult> {
  const key = `dismiss:${job}:${intent.itemKey}`;
  return withRetries(() =>
    db.transaction(async (tx): Promise<IntentResult> => {
      const gated = await gate(tx, job, me);
      if (!gated) return { ok: false, refusal: "job_unknown" };
      const [first] = await tx.select({ key: events.idempotencyKey }).from(events).where(eq(events.idempotencyKey, key));
      if (first) return { ok: true, intent: key };
      const offer = gated.can.dismiss;
      if (typeof offer !== "string") return offer.no === "role" ? { ok: false, refusal: "role" } : { ok: false, refusal: "not_allowed", dismiss: "not_offered" };
      if (offer !== intent.itemKey) return { ok: false, refusal: "item_changed" };
      const event: NewEvent = { type: attentionDismissed, source: "web", payload: { attempt: gated.row.attempt, item_key: intent.itemKey, by: me.actor, request_id: intent.requestId }, idempotencyKey: key };
      await insertEvents(tx, jobStream(job), [event]);
      return { ok: true, intent: key };
    }),
  );
}

function retryJobRefusal(no: Exclude<JobActions["retryJob"], true>["no"], row: BoardRow): IntentResult {
  switch (no) {
    case "role":
      return { ok: false, refusal: "role" };
    case "not_failed":
      return { ok: false, refusal: "not_failed", stage: row.stage };
    case "too_many_attempts":
      return { ok: false, refusal: "too_many_attempts" };
    case "retry_open":
      return { ok: false, refusal: "retry_open", note: row.retry?.note ?? null };
  }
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

export async function submitIntent(db: Db, tasks: () => Promise<TaskStarter>, me: Actor, job: JobId, intent: Intent): Promise<IntentState> {
  const recorded = await recordIntent(db, me, job, intent);
  if (!recorded.ok) return recorded;
  const starter = await Promise.resolve().then(tasks).catch(() => null);
  const kicked = starter ? await kickJob(starter, job, { cause: "intent", id: intent.requestId ?? recorded.intent }) : null;
  return { ...recorded, kicked: kicked !== null };
}

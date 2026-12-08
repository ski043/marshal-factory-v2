import { type Actor, type ActorId, type Answer, AttemptNumber, type BoardRow, boardCard, clipText, COMMAND_LIMITS, scrubText, mergeIdOf, type ControlReason, type ControlRequest, controlIdOf, handBackSteer, type ItemKey, type JobActions, type JobId, jobActions, MESSAGE_TEXT_MAX, type No, parseActor, type QuestionId, type Stage, stopKey, type TaskStarter, type TurnId } from "@factory/core";
import { answerRecorded, attemptIfLater, attemptRetryRequested, attentionDismissed, commandRequested, controlRequested, driverChanged, mergeApproved, prRetryRequested, revertRetryRequested } from "@factory/events";
import { and, eq, sql } from "drizzle-orm";
import { loadBoardRow } from "./board";
import { type PrRetryBlock, prRetryBlock } from "./dispatch";
import type { Db, Queryable, Tx } from "./pool";
import { accounts, events, jobs, members } from "./schema";
import { insertEvents, type NewEvent, withRetries } from "./store";
import { commandIdOf } from "./jobs";
import { streamHead } from "./read";
import { attemptStream, jobStream } from "./streams";
import { turnHome, UnknownTurn } from "./turns";
import { hintJob, kickJob, wakeJob } from "./wakes";

export type ControlIntent =
  | { kind: "steer"; text: string; requestId: string }
  | { kind: "interrupt"; requestId: string }
  | { kind: "stop"; requestId: string; reason: Extract<ControlReason, "owner" | "source"> }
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
  | { kind: "take_over"; displaces: ActorId | null; requestId: string }
  | { kind: "hand_back"; note: string | null; requestId: string }
  | { kind: "run_command"; text: string; requestId: string }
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
  | { refusal: "retry_open"; note: string | null }
  | { refusal: "held_by"; by: ActorId | null }
  | { refusal: "not_driver" }
  | { refusal: "not_held" }
  | { refusal: "terminal" }
  | { refusal: "not_started" }
  | { refusal: "merging" }
  | { refusal: "command_open" }
  | { refusal: "turn_live" }
  | { refusal: "no_sandbox" }
  | { refusal: "secret_in_command" };

export type IntentResult = { ok: true; intent: string } | ({ ok: false } & IntentRefusal);

export type IntentState = { ok: true; intent: string; kicked: boolean } | ({ ok: false } & IntentRefusal);

export function recordIntent(db: Db, me: Actor, job: JobId, intent: Intent): Promise<IntentResult> {
  switch (intent.kind) {
    case "answer":
      return recordAnswer(db, me, job, intent);
    case "retry_pr":
      return recordPrRetry(db, me, job, intent);
    case "approve_merge":
      return recordApproval(db, me, job, intent);
    case "retry_revert":
      return recordRevertRetry(db, me, job, intent);
    case "retry_job":
      return recordJobRetry(db, me, job, intent);
    case "dismiss":
      return recordDismiss(db, me, job, intent);
    case "take_over":
    case "hand_back":
      return recordDriver(db, me, job, intent);
    case "run_command":
      return recordCommand(db, me, job, intent);
    case "steer":
    case "interrupt":
    case "stop":
      return recordControl(db, me, job, intent);
  }
}

async function gate(tx: Tx, job: JobId, me: Actor): Promise<{ row: BoardRow; can: JobActions } | null> {
  const [locked] = await tx.select({ id: jobs.id }).from(jobs).where(eq(jobs.id, job)).for("update");
  const row = locked ? await loadBoardRow(tx, job) : null;
  return row ? { row, can: jobActions(boardCard(row).acts, me) } : null;
}

function refusalOf(no: No, row: BoardRow, notOffered: IntentResult = { ok: false, refusal: "no_control", stage: row.stage }): IntentResult {
  switch (no.no) {
    case "not_offered":
      return notOffered;
    case "stopping":
      return { ok: false, refusal: "already_stopped" };
    case "no_control":
      return { ok: false, refusal: "no_control", stage: row.stage };
    case "held_by":
      return { ok: false, refusal: "held_by", by: no.by ?? null };
    case "not_failed":
      return { ok: false, refusal: "not_failed", stage: row.stage };
    case "retry_open":
      return { ok: false, refusal: "retry_open", note: row.retry?.note ?? null };
    case "role":
    case "terminal":
    case "not_started":
    case "merging":
    case "not_driver":
    case "not_held":
    case "command_open":
    case "turn_live":
    case "no_sandbox":
    case "too_many_attempts":
      return { ok: false, refusal: no.no };
  }
}

const CONTROL_ACTION = { steer: "steer", interrupt: "interrupt", stop: "stop" } as const satisfies Record<ControlIntent["kind"], keyof JobActions>;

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
      const offer = can[CONTROL_ACTION[intent.kind]];
      if (offer !== true) return refusalOf(offer, row);
      const reason: ControlReason = intent.kind === "stop" ? intent.reason : "owner";
      const event = controlEvent(await clockNow(tx), attempt, me.actor, intent.kind === "steer" ? intent.text : null, intent.kind, reason, intent.requestId, key);
      await insertEvents(tx, jobStream(job), [event]);
      await wakeJob(tx, job);
      return { ok: true, intent: key };
    }),
  );
}

/** Read after the row lock, not now()'s transaction start, so id order is the order the controls commit in. */
async function clockNow(tx: Tx): Promise<Date> {
  const { rows } = await tx.execute<{ now: Date | string }>(sql`select clock_timestamp() as now`);
  return new Date(rows[0]!.now);
}

/** Who writes a control of each reason: the dashboard, the reactor, or the ingestSource task. */
const CONTROL_WRITER = { owner: "web", pr_closed: "factory", source: "workflows" } as const satisfies Record<ControlReason, string>;

function controlEvent(recordedAt: Date, attempt: AttemptNumber, by: ActorId, text: string | null, kind: ControlIntent["kind"], reason: ControlReason, requestId: string | null, key: string): NewEvent {
  const fileKind = reason === "pr_closed" ? "interrupt" : kind;
  return {
    type: controlRequested,
    source: CONTROL_WRITER[reason],
    payload: { control_id: controlIdOf(fileKind, recordedAt, requestId ?? key), kind, text, reason, by, request_id: requestId, attempt: attemptIfLater(attempt) },
    idempotencyKey: key,
  };
}

async function recordDriver(db: Db, me: Actor, job: JobId, intent: Extract<Intent, { kind: "take_over" | "hand_back" }>): Promise<IntentResult> {
  return withRetries(() =>
    db.transaction(async (tx): Promise<IntentResult> => {
      if (intent.kind === "take_over" && me.role === "member" && !(await holdsActiveSeat(tx, me.actor))) return { ok: false, refusal: "role" };
      const gated = await gate(tx, job, me);
      if (!gated) return { ok: false, refusal: "job_unknown" };
      const { row, can } = gated;
      const key = driverKey(job, row.attempt, intent.requestId);
      const [first] = await tx.select({ key: events.idempotencyKey }).from(events).where(eq(events.idempotencyKey, key));
      if (first) return { ok: true, intent: key };
      const previous = row.driver?.by ?? null;
      if (intent.kind === "take_over") {
        const offer = can.takeOver;
        if (offer === true && previous === me.actor) return { ok: true, intent: key };
        if (offer === "force" && intent.displaces !== previous) return { ok: false, refusal: "held_by", by: previous };
        if (offer !== true && offer !== "force") return refusalOf(offer, row);
        await writeDriverChange(tx, me.actor, job, row, { how: offer === "force" ? "force" : "take_over", driver: me.actor, note: null }, null, intent.requestId);
        return { ok: true, intent: key };
      }
      const offer = can.handBack;
      if (offer !== true && offer !== "force") return refusalOf(offer, row);
      const handed = handBackSteer(row.stage, intent.note, row.commands.unpushed);
      if ("refused" in handed) return { ok: false, refusal: "no_control", stage: row.stage };
      const note = intent.note?.trim() ? intent.note.trim().slice(0, MESSAGE_TEXT_MAX) : null;
      await writeDriverChange(tx, me.actor, job, row, { how: offer === "force" ? "force" : "hand_back", driver: null, note }, handed.steer, intent.requestId);
      return { ok: true, intent: key };
    }),
  );
}

const driverKey = (job: JobId, attempt: number, requestId: string) => `driver:${job}#${attempt}:${requestId}`;

type DriverChange = { how: "take_over" | "hand_back" | "force"; driver: ActorId | null; note: string | null };

/** Appends a driver change, and the steer a hand back carries, to a job whose row this transaction holds locked. */
async function writeDriverChange(tx: Tx, by: ActorId, job: JobId, row: BoardRow, change: DriverChange, steer: string | null, requestId: string): Promise<void> {
  const attempt = AttemptNumber.parse(row.attempt);
  const changed: NewEvent = { type: driverChanged, source: "web", payload: { attempt, ...change, previous: row.driver?.by ?? null, by, request_id: requestId }, idempotencyKey: driverKey(job, attempt, requestId) };
  const steered = steer === null ? [] : [controlEvent(await clockNow(tx), attempt, by, steer, "steer", "owner", requestId, `control:${job}:${requestId}`)];
  await insertEvents(tx, jobStream(job), [changed, ...steered]);
  await wakeJob(tx, job);
}

/**
 * Locks a member's active seat before the job row, the order removeMember takes them in, so a take over and a removal
 * serialize: a take over that waited on a removal finds no active seat, and a removal that waited on a take over hands it back.
 */
async function holdsActiveSeat(tx: Tx, actor: ActorId): Promise<boolean> {
  const user = parseActor(actor);
  if (user.kind !== "user") return false;
  const seats = await tx
    .select({ login: members.login })
    .from(members)
    .innerJoin(accounts, and(eq(accounts.providerId, "github"), eq(accounts.accountId, members.githubId)))
    .where(and(eq(accounts.userId, user.id), eq(members.state, "active")))
    .for("share", { of: members });
  return seats.length > 0;
}

/**
 * The owner's forced hand back of a job one of `drivers` holds, written inside a member's removal. A removal must not leave a
 * removed member driving, so it also hands back past an open command: the steer names that command, and the reactor runs the
 * steer's turn only after the command ends.
 */
export async function handBackFrom(tx: Tx, by: ActorId, job: JobId, drivers: readonly ActorId[], requestId: string): Promise<boolean> {
  const [locked] = await tx.select({ id: jobs.id }).from(jobs).where(eq(jobs.id, job)).for("update");
  const row = locked ? await loadBoardRow(tx, job) : null;
  const held = row?.driver?.by;
  if (!row || !held || !drivers.includes(held)) return false;
  const { open, unpushed } = row.commands;
  const handed = handBackSteer(row.stage, null, open ? [...unpushed, open] : unpushed);
  await writeDriverChange(tx, by, job, row, { how: "force", driver: null, note: null }, "steer" in handed ? handed.steer : null, requestId);
  return true;
}

/**
 * The attempt stream's version is read before the board row, and command.requested is appended against it. A turn requested
 * after the read conflicts here, and one requested before it is live in the row: a command and a turn never share a sandbox.
 */
async function recordCommand(db: Db, me: Actor, job: JobId, intent: Extract<Intent, { kind: "run_command" }>): Promise<IntentResult> {
  return withRetries(() =>
    db.transaction(async (tx): Promise<IntentResult> => {
      const [locked] = await tx.select({ attempt: jobs.attempt }).from(jobs).where(eq(jobs.id, job)).for("update");
      if (!locked) return { ok: false, refusal: "job_unknown" };
      const attempt = AttemptNumber.parse(locked.attempt);
      const id = commandIdOf(job, attempt, intent.requestId);
      const key = `command-requested:${id}`;
      const [first] = await tx.select({ key: events.idempotencyKey }).from(events).where(eq(events.idempotencyKey, key));
      if (first) return { ok: true, intent: key };
      const stream = attemptStream(job, attempt);
      const version = await streamHead(tx, stream);
      const row = await loadBoardRow(tx, job);
      if (!row) return { ok: false, refusal: "job_unknown" };
      const offer = jobActions(boardCard(row).acts, me).runCommand;
      if (offer !== true) return refusalOf(offer, row);
      if (scrubText(intent.text) !== intent.text) return { ok: false, refusal: "secret_in_command" };
      const text = clipText(intent.text, COMMAND_LIMITS.textMax);
      const event: NewEvent = { type: commandRequested, source: "web", payload: { id, text, by: me.actor, request_id: intent.requestId }, idempotencyKey: key };
      await insertEvents(tx, stream, [event], { expectedVersion: version });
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
      const notOffered: IntentResult = { ok: false, refusal: "not_allowed", merge: "not_offered" };
      if ("no" in offer) return offer.no === "merging" ? notOffered : refusalOf(offer, gated.row, notOffered);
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
      if (offer !== true) return refusalOf(offer, gated.row, { ok: false, refusal: "not_allowed", revert: "not_offered" });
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
      if (can.retryJob !== true) return refusalOf(can.retryJob, row);
      const event: NewEvent = { type: attemptRetryRequested, source: "web", payload: { from: intent.from, note: intent.note, by: me.actor, request_id: intent.requestId }, idempotencyKey: key };
      await insertEvents(tx, jobStream(job), [event]);
      await wakeJob(tx, job);
      return { ok: true, intent: key };
    }),
  );
}

async function recordDismiss(db: Db, me: Actor, job: JobId, intent: Extract<Intent, { kind: "dismiss" }>): Promise<IntentResult> {
  const key = `dismiss:${job}:${intent.itemKey}`;
  return withRetries(() =>
    db.transaction(async (tx): Promise<IntentResult> => {
      const gated = await gate(tx, job, me);
      if (!gated) return { ok: false, refusal: "job_unknown" };
      const [first] = await tx.select({ key: events.idempotencyKey }).from(events).where(eq(events.idempotencyKey, key));
      if (first) return { ok: true, intent: key };
      const offer = gated.can.dismiss;
      if (typeof offer !== "string") return refusalOf(offer, gated.row, { ok: false, refusal: "not_allowed", dismiss: "not_offered" });
      if (offer !== intent.itemKey) return { ok: false, refusal: "item_changed" };
      const event: NewEvent = { type: attentionDismissed, source: "web", payload: { attempt: gated.row.attempt, item_key: intent.itemKey, by: me.actor, request_id: intent.requestId }, idempotencyKey: key };
      await insertEvents(tx, jobStream(job), [event]);
      return { ok: true, intent: key };
    }),
  );
}

async function recordPrRetry(db: Db, me: Actor, job: JobId, intent: Extract<Intent, { kind: "retry_pr" }>): Promise<IntentResult> {
  const home = await turnHome(db, intent.turn).catch((error: unknown) => (error instanceof UnknownTurn ? null : Promise.reject(error)));
  if (home?.job !== job) return { ok: false, refusal: "job_unknown" };
  const block = await prRetryBlock(db, intent.turn);
  const key = `retry-pr:${job}:${intent.requestId}`;
  const event = { type: prRetryRequested, source: "web", payload: { turn_id: intent.turn, by: me.actor, request_id: intent.requestId }, idempotencyKey: key };
  return withRetries(() =>
    db.transaction(async (tx): Promise<IntentResult> => {
      const gated = await gate(tx, job, me);
      if (!gated) return { ok: false, refusal: "job_unknown" };
      if (gated.can.retryPr !== true) return refusalOf(gated.can.retryPr, gated.row);
      if (block) return { ok: false, refusal: "not_allowed", block };
      if (gated.row.stopRequested) return { ok: false, refusal: "already_stopped" };
      const [row] = await insertEvents(tx, jobStream(job), [event]);
      if (row?.inserted) await wakeJob(tx, job);
      return { ok: true, intent: key };
    }),
  );
}

const answerKey = (job: JobId, questionId: string) => `answer:${job}:${questionId}`;

export async function questionAnswered(db: Queryable, job: JobId, questionId: string): Promise<boolean> {
  const [first] = await db.select({ seq: events.seq }).from(events).where(eq(events.idempotencyKey, answerKey(job, questionId))).limit(1);
  return first !== undefined;
}

async function recordAnswer(db: Db, me: Actor, job: JobId, intent: Extract<Intent, { kind: "answer" }>): Promise<IntentResult> {
  const key = answerKey(job, intent.questionId);
  const event: NewEvent = {
    type: answerRecorded,
    source: "web",
    payload: { question_id: intent.questionId, option: intent.option, text: intent.text, by: me.actor, request_id: intent.requestId },
    idempotencyKey: key,
  };
  return withRetries(() =>
    db.transaction(async (tx): Promise<IntentResult> => {
      const gated = await gate(tx, job, me);
      if (!gated) return { ok: false, refusal: "job_unknown" };
      const [first] = await tx.select({ payload: events.payload }).from(events).where(eq(events.idempotencyKey, key));
      if (first) {
        const { question_id, option, text, by: answeredBy } = answerRecorded.payload.parse(first.payload);
        return { ok: false, refusal: "already_answered", answer: { questionId: question_id, option, text, by: answeredBy } };
      }
      const offer = gated.can.answer;
      if (offer !== true) return refusalOf(offer, gated.row, { ok: false, refusal: "question_closed" });
      const open = gated.row.question;
      if (open?.id !== intent.questionId) return { ok: false, refusal: "question_closed" };
      if (intent.option !== null && intent.option >= open.options.length) return { ok: false, refusal: "not_an_option" };
      await insertEvents(tx, jobStream(job), [event]);
      await wakeJob(tx, job);
      return { ok: true, intent: key };
    }),
  );
}

export async function submitIntent(db: Db, tasks: () => Promise<TaskStarter>, me: Actor, job: JobId, intent: Intent): Promise<IntentState> {
  const recorded = await recordIntent(db, me, job, intent);
  if (!recorded.ok) return recorded;
  const starter = await Promise.resolve().then(tasks).catch(() => null);
  const kicked = starter ? await kickJob(starter, job, { cause: "intent", id: intent.requestId ?? recorded.intent }) : null;
  return { ...recorded, kicked: kicked !== null };
}

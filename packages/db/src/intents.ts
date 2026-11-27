import type { Answer, JobId, QuestionId, TaskStarter, TurnId } from "@factory/core";
import { answerRecorded, prRetryRequested } from "@factory/events";
import { eq } from "drizzle-orm";
import { type PrRetryBlock, prRetryBlock } from "./dispatch";
import type { Db } from "./pool";
import { questionOf } from "./question";
import { events, jobs } from "./schema";
import { insertEvents, type NewEvent, VersionConflict } from "./store";
import { jobStream } from "./streams";
import { turnHome, UnknownTurn } from "./turns";
import { kickJob, wakeJob } from "./wakes";

export type Intent =
  | { kind: "retry_pr"; turn: TurnId; by: string; requestId: string }
  | { kind: "answer"; questionId: QuestionId; option: number | null; text: string; by: string; requestId: string };

export type IntentRefusal =
  | { refusal: "job_unknown" }
  | { refusal: "not_allowed"; block: PrRetryBlock }
  | { refusal: "question_closed" }
  | { refusal: "not_an_option" }
  | { refusal: "already_answered"; answer: Answer };

export type IntentResult = { ok: true; intent: string } | ({ ok: false } & IntentRefusal);

export type IntentState = { ok: true; intent: string; kicked: boolean } | ({ ok: false } & IntentRefusal);

const MAX_TRIES = 3;

export function recordIntent(db: Db, job: JobId, intent: Intent): Promise<IntentResult> {
  return intent.kind === "answer" ? recordAnswer(db, job, intent) : recordPrRetry(db, job, intent);
}

async function recordPrRetry(db: Db, job: JobId, intent: Extract<Intent, { kind: "retry_pr" }>): Promise<IntentResult> {
  const home = await turnHome(db, intent.turn).catch((error: unknown) => (error instanceof UnknownTurn ? null : Promise.reject(error)));
  if (home?.job !== job) return { ok: false, refusal: "job_unknown" };
  const block = await prRetryBlock(db, intent.turn);
  if (block) return { ok: false, refusal: "not_allowed", block };

  const key = `retry-pr:${job}:${intent.requestId}`;
  const event = { type: prRetryRequested, source: "web", payload: { turn_id: intent.turn, by: intent.by, request_id: intent.requestId }, idempotencyKey: key };
  return withRetries(async () => {
    await db.transaction(async (tx) => {
      const [row] = await insertEvents(tx, jobStream(job), [event]);
      if (row?.inserted) await wakeJob(tx, job);
    });
    return { ok: true, intent: key };
  });
}

async function recordAnswer(db: Db, job: JobId, intent: Extract<Intent, { kind: "answer" }>): Promise<IntentResult> {
  const key = `answer:${job}:${intent.questionId}`;
  const event: NewEvent = {
    type: answerRecorded,
    source: "web",
    payload: { question_id: intent.questionId, option: intent.option, text: intent.text, by: intent.by, request_id: intent.requestId },
    idempotencyKey: key,
  };
  return withRetries(() =>
    db.transaction(async (tx): Promise<IntentResult> => {
      const [row] = await tx.select({ stage: jobs.stage, question: jobs.question }).from(jobs).where(eq(jobs.id, job)).for("update");
      if (!row) return { ok: false, refusal: "job_unknown" };
      const [first] = await tx.select({ payload: events.payload }).from(events).where(eq(events.idempotencyKey, key));
      if (first) {
        const { question_id, option, text, by } = answerRecorded.payload.parse(first.payload);
        return { ok: false, refusal: "already_answered", answer: { questionId: question_id, option, text, by } };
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
      if (!(error instanceof VersionConflict) || tries >= MAX_TRIES) throw error;
    }
  }
}

export async function submitIntent(db: Db, tasks: () => Promise<TaskStarter>, job: JobId, intent: Intent): Promise<IntentState> {
  const recorded = await recordIntent(db, job, intent);
  if (!recorded.ok) return recorded;
  const starter = await Promise.resolve().then(tasks).catch(() => null);
  const kicked = starter ? await kickJob(starter, job, { cause: "intent", id: intent.requestId }) : null;
  return { ...recorded, kicked: kicked !== null };
}

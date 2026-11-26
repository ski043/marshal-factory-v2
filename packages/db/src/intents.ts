import type { JobId, TaskStarter, TurnId } from "@factory/core";
import { prRetryRequested } from "@factory/events";
import { type PrRetryBlock, prRetryBlock } from "./dispatch";
import type { Db } from "./pool";
import { insertEvents, VersionConflict } from "./store";
import { jobStream } from "./streams";
import { turnHome, UnknownTurn } from "./turns";
import { kickJob, wakeJob } from "./wakes";

export type Intent = { kind: "retry_pr"; turn: TurnId; by: string; requestId: string };

export type IntentRefusal = { refusal: "job_unknown" } | { refusal: "not_allowed"; block: PrRetryBlock };

export type IntentResult = { ok: true; intent: string } | ({ ok: false } & IntentRefusal);

export type IntentState = { ok: true; intent: string; kicked: boolean } | ({ ok: false } & IntentRefusal);

/** The only writer of human intents: checks the intent's precondition, then appends it keyed by its request id and wakes the job. */
export async function recordIntent(db: Db, job: JobId, intent: Intent): Promise<IntentResult> {
  const home = await turnHome(db, intent.turn).catch((error: unknown) => (error instanceof UnknownTurn ? null : Promise.reject(error)));
  if (home?.job !== job) return { ok: false, refusal: "job_unknown" };
  const block = await prRetryBlock(db, intent.turn);
  if (block) return { ok: false, refusal: "not_allowed", block };

  const key = `retry-pr:${job}:${intent.requestId}`;
  const event = { type: prRetryRequested, source: "web", payload: { turn_id: intent.turn, by: intent.by, request_id: intent.requestId }, idempotencyKey: key };
  for (let tries = 1; ; tries++) {
    try {
      await db.transaction(async (tx) => {
        const [row] = await insertEvents(tx, jobStream(job), [event]);
        if (row?.inserted) await wakeJob(tx, job);
      });
      return { ok: true, intent: key };
    } catch (error) {
      if (!(error instanceof VersionConflict) || tries >= 3) throw error;
    }
  }
}

/** recordIntent, then kick the job. A failed kick still returns ok: the wake row stays due. */
export async function submitIntent(db: Db, tasks: () => Promise<TaskStarter>, job: JobId, intent: Intent): Promise<IntentState> {
  const recorded = await recordIntent(db, job, intent);
  if (!recorded.ok) return recorded;
  const starter = await tasks().catch(() => null);
  const kicked = starter ? await kickJob(starter, job, { cause: "intent", id: intent.requestId }) : null;
  return { ...recorded, kicked: kicked !== null };
}

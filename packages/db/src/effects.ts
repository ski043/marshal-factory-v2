import { type Effect, type EffectId, EFFECT_RETRY, type EffectResult, factoryEventId, type JobId, type JobProgress } from "@factory/core";
import { attemptIfLater, clip, effectFailed, effectFinished, effectStarted, mergeRecorded, TITLE_MAX } from "@factory/events";
import { and, eq, or, sql } from "drizzle-orm";
import { mergeRecordedKey } from "./job-progress";
import type { Db, Queryable, Tx } from "./pool";
import { events } from "./schema";
import { moveStage } from "./stage";
import { insertEvents, isDeadlock, type NewEvent, VersionConflict } from "./store";
import { jobStream } from "./streams";
import { wakeJob } from "./wakes";

export async function startEffect(db: Db, p: JobProgress, effect: Effect, attempt: number, runId: string, now: Date): Promise<"recorded" | "already" | "conflict"> {
  const event: NewEvent = {
    type: effectStarted,
    source: "workflows",
    payload: { effect_id: effect.id, args: effect, attempt, run_id: runId, lease_until: new Date(now.getTime() + EFFECT_RETRY.leaseMs).toISOString(), job_attempt: attemptIfLater(p.attempt.n) },
    idempotencyKey: `effect:${effect.id}#${attempt}`,
  };
  try {
    return await db.transaction(async (tx) => {
      const [row] = await insertEvents(tx, jobStream(p.job.id), [event], { expectedVersion: p.job.version });
      return row?.inserted ? "recorded" : "already";
    });
  } catch (error) {
    if (error instanceof VersionConflict || isDeadlock(error)) return "conflict";
    throw error;
  }
}

async function appendKeyed(db: Db, job: JobId, batch: NewEvent[], then?: (tx: Tx, at: Date) => Promise<void>): Promise<"recorded" | "already"> {
  for (let tries = 1; ; tries++) {
    try {
      return await db.transaction(async (tx) => {
        const [first] = await insertEvents(tx, jobStream(job), batch);
        if (!first?.inserted) return "already";
        await then?.(tx, first.createdAt);
        await wakeJob(tx, job);
        return "recorded";
      });
    } catch (error) {
      if (!(error instanceof VersionConflict || isDeadlock(error)) || tries >= 3) throw error;
    }
  }
}

export function finishEffect(db: Db, p: JobProgress, effect: Effect, attempt: number, result: EffectResult): Promise<"recorded" | "already"> {
  const finished: NewEvent = { type: effectFinished, source: "workflows", payload: { effect_id: effect.id, attempt, result }, idempotencyKey: `effect-finished:${effect.id}` };
  const merged = effect.op === "merge_pr" && result.kind === "merged" ? { effect, result } : null;
  const recorded: NewEvent[] = merged
    ? [
        {
          type: mergeRecorded,
          source: "workflows",
          payload: {
            attempt: p.attempt.n,
            number: merged.effect.number,
            sha: merged.result.mergeSha,
            via: "factory",
            by: null,
            head_sha: merged.effect.headSha,
            method: merged.result.method,
            trigger: merged.effect.via,
            ...(merged.result.mainBefore ? { main_before: merged.result.mainBefore } : {}),
          },
          idempotencyKey: mergeRecordedKey(p),
        },
      ]
    : [];
  return appendKeyed(db, p.job.id, [finished, ...recorded], async (tx, at) => {
    if (merged) await moveStage(tx, p.job.id, { stage: "merged", at, eventId: factoryEventId("merged", merged.result.mergeSha), branch: p.job.branch });
  });
}

export function failEffect(db: Db, p: JobProgress, effect: Effect, attempt: number, error: string, nextAt: Date | null): Promise<"recorded" | "already"> {
  const event: NewEvent = {
    type: effectFailed,
    source: "workflows",
    payload: { effect_id: effect.id, attempt, error: clip(error, TITLE_MAX), next_at: nextAt?.toISOString() ?? null },
    idempotencyKey: `effect-failed:${effect.id}#${attempt}`,
  };
  return appendKeyed(db, p.job.id, [event]);
}

/** Whether the effect is over: it finished, or it failed with no retry left. */
export async function effectSettled(db: Queryable, job: JobId, effect: EffectId): Promise<boolean> {
  const [row] = await db
    .select({ seq: events.seq })
    .from(events)
    .where(
      or(
        eq(events.idempotencyKey, `effect-finished:${effect}`),
        and(eq(events.job, job), eq(events.type, effectFailed.type), sql`${events.payload}->>'effect_id' = ${effect}`, sql`${events.payload}->'next_at' = 'null'::jsonb`),
      ),
    )
    .limit(1);
  return row !== undefined;
}

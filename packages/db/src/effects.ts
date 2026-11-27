import { type Effect, EFFECT_RETRY, type EffectResult, factoryEventId, type JobId, type JobProgress } from "@factory/core";
import { clip, effectFailed, effectFinished, effectStarted, mergeRecorded, TITLE_MAX } from "@factory/events";
import type { Db, Tx } from "./pool";
import { moveStage } from "./stage";
import { insertEvents, type NewEvent, VersionConflict } from "./store";
import { jobStream } from "./streams";
import { wakeJob } from "./wakes";

/**
 * effect.started, before the outside call. Fenced on the job version the reactor decided from, so two runs deciding from
 * the same facts start one performer; "conflict" and "already" mean reload and decide again.
 */
export async function startEffect(db: Db, p: JobProgress, effect: Effect, attempt: number, runId: string, now: Date): Promise<"recorded" | "already" | "conflict"> {
  const event: NewEvent = {
    type: effectStarted,
    source: "workflows",
    payload: { effect_id: effect.id, args: effect, attempt, run_id: runId, lease_until: new Date(now.getTime() + EFFECT_RETRY.leaseMs).toISOString() },
    idempotencyKey: `effect:${effect.id}#${attempt}`,
  };
  try {
    return await db.transaction(async (tx) => {
      const [row] = await insertEvents(tx, jobStream(p.job.id), [event], { expectedVersion: p.job.version });
      return row?.inserted ? "recorded" : "already";
    });
  } catch (error) {
    if (error instanceof VersionConflict) return "conflict";
    throw error;
  }
}

/** Appends at the stream's head: these facts are keyed per effect, so a retry or a second writer dedupes rather than conflicts. */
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
      if (!(error instanceof VersionConflict) || tries >= 3) throw error;
    }
  }
}

/**
 * effect.finished, once per effect. A merge also records merge.recorded, keyed per attempt so the observer's later human_merge
 * dedupes against it, and moves the job to merged, all in one transaction.
 */
export function finishEffect(db: Db, p: JobProgress, effect: Effect, attempt: number, result: EffectResult): Promise<"recorded" | "already"> {
  const finished: NewEvent = { type: effectFinished, source: "workflows", payload: { effect_id: effect.id, attempt, result }, idempotencyKey: `effect-finished:${effect.id}` };
  const merged = effect.op === "merge_pr" && result.kind === "merged" ? { effect, result } : null;
  const recorded: NewEvent[] = merged
    ? [
        {
          type: mergeRecorded,
          source: "workflows",
          payload: { attempt: p.attempt.n, number: merged.effect.number, sha: merged.result.mergeSha, via: "factory", by: null, head_sha: merged.effect.headSha, method: merged.result.method, trigger: merged.effect.via },
          idempotencyKey: `merge-recorded:${p.job.id}#${p.attempt.n}`,
        },
      ]
    : [];
  return appendKeyed(db, p.job.id, [finished, ...recorded], async (tx, at) => {
    if (merged) await moveStage(tx, p.job.id, { stage: "merged", at, eventId: factoryEventId("merged", merged.result.mergeSha), branch: p.job.branch });
  });
}

/** A transient failure of one attempt; a null `nextAt` gives the effect up. */
export function failEffect(db: Db, p: JobProgress, effect: Effect, attempt: number, error: string, nextAt: Date | null): Promise<"recorded" | "already"> {
  const event: NewEvent = {
    type: effectFailed,
    source: "workflows",
    payload: { effect_id: effect.id, attempt, error: clip(error, TITLE_MAX), next_at: nextAt?.toISOString() ?? null },
    idempotencyKey: `effect-failed:${effect.id}#${attempt}`,
  };
  return appendKeyed(db, p.job.id, [event]);
}

import { type AttemptNumber, attemptBranch, type JobId, type RetryRecord, retryMoveId } from "@factory/core";
import { attemptStarted } from "@factory/events";
import { eq, sql } from "drizzle-orm";
import type { Tx } from "./pool";
import { jobs } from "./schema";
import { moveStage } from "./stage";
import { insertEvents } from "./store";
import { attemptStream } from "./streams";
import { wakeJob } from "./wakes";

/**
 * The only writer of attempt.started. Attempt 1 is claimJob's, with no retry. Attempt n + 1 carries the retry record of n and,
 * in the same transaction, moves the job failed → queued on the new attempt's branch and wakes it, so a retried job is never
 * left failed with a new attempt and no turn. Returns the new attempt stream's version, requestTurn's fence.
 */
export async function openAttempt(tx: Tx, job: JobId, attempt: AttemptNumber, retry: RetryRecord | null, source: string): Promise<{ version: number } | "already"> {
  if ((attempt === 1) !== (retry === null)) throw new Error(`attempt ${attempt} of ${job} ${retry ? "cannot carry" : "needs"} a retry record`);
  const [started] = await insertEvents(tx, attemptStream(job, attempt), [{ type: attemptStarted, source, payload: retry ? { retry } : {}, idempotencyKey: `attempt-started:${job}#${attempt}` }]);
  if (!started?.inserted) return "already";
  if (retry) {
    const [row] = await tx.select({ key: jobs.key, now: sql<Date | string>`now()` }).from(jobs).where(eq(jobs.id, job));
    const move = await moveStage(tx, job, { stage: "queued", at: new Date(row!.now), eventId: retryMoveId(job, attempt), branch: attemptBranch(row!.key, attempt) }, source);
    if (move.outcome !== "apply") throw new Error(`attempt ${attempt} of ${job} cannot start: ${move.reason}`);
    await wakeJob(tx, job);
  }
  return { version: started.streamVersion };
}

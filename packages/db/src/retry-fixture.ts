import { AttemptNumber, type JobId, JOB_LIMITS, type RetryRecord } from "@factory/core";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { openAttempt } from "./attempts";
import type { Db } from "./pool";
import { jobs } from "./schema";

/** Opens the next attempt of a failed job, as P3-5's reactor will. Tests only: the production writer is recordJobFact. */
export async function retryFailedJob(db: Db, job: JobId, failedAt = new Date()): Promise<{ attempt: AttemptNumber; record: RetryRecord }> {
  return db.transaction(async (tx) => {
    const [row] = await tx.select({ attempt: jobs.attempt }).from(jobs).where(eq(jobs.id, job)).for("update");
    const of = AttemptNumber.parse(row!.attempt);
    const record: RetryRecord = {
      of,
      by: "jan",
      request_id: randomUUID(),
      note: null,
      failure: { cause: "stop", outcome: null, at: failedAt.toISOString() },
      pr: null,
      spendUsd: 0,
      keepSandboxUntil: new Date(failedAt.getTime() + JOB_LIMITS.keptSandboxMs).toISOString(),
    };
    const attempt = AttemptNumber.parse(of + 1);
    if ((await openAttempt(tx, job, attempt, record, "test")) === "already") throw new Error(`attempt ${attempt} of ${job} was already open`);
    return { attempt, record };
  });
}

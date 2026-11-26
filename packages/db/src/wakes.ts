import { type JobId, type JobProgress, type KickReason, kickKey, type TaskStarter } from "@factory/core";
import { sql } from "drizzle-orm";
import type { Queryable, Tx } from "./pool";
import { jobStream } from "./streams";

/** In the transaction of the fact that should move the job: wake_at = now() and a new version, so a reactor exiting on an older load fails its compare. */
export async function wakeJob(tx: Tx, job: JobId): Promise<void> {
  await tx.execute(sql`
    insert into job_wakes (job, wake_at, version) values (${job}, now(), 1)
    on conflict (job) do update set wake_at = now(), version = job_wakes.version + 1`);
}

/**
 * The reactor's exit. Sets wake_at = next only while the wake row is still at the version the reactor loaded and the job
 * stream is still at its loaded head. "moved": something woke the job after the load, so the reactor decides again.
 */
export async function scheduleWake(db: Queryable, p: Pick<JobProgress, "job" | "wake">, next: Date | null): Promise<"settled" | "moved"> {
  const { rows } = await db.execute(sql`
    insert into job_wakes as w (job, wake_at, version)
    select ${p.job.id}::text, ${next?.toISOString() ?? null}::timestamptz, ${p.wake.version + 1}::bigint
    where (select coalesce(max(stream_version), 0) from events where stream = ${jobStream(p.job.id)}) = ${p.job.version}
    on conflict (job) do update set wake_at = excluded.wake_at, version = excluded.version where w.version = ${p.wake.version}
    returning job`);
  return rows.length > 0 ? "settled" : "moved";
}

/** Best effort: a lost kick leaves the wake row due. */
export async function kickJob(tasks: TaskStarter, job: JobId, reason: KickReason): Promise<{ runId: string } | null> {
  try {
    return await tasks.start("advanceJob", [{ job }], kickKey(job, reason));
  } catch (error) {
    console.error(JSON.stringify({ level: "warn", component: "reactor", msg: "kick failed; the wake row stays due", job, reason, error: String(error) }));
    return null;
  }
}

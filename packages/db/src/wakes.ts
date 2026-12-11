import { type JobId, type JobProgress, type KickReason, kickKey, type TaskStarter } from "@factory/core";
import { sql } from "drizzle-orm";
import type { Queryable, Tx } from "./pool";
import { jobStream } from "./streams";

export async function wakeJob(tx: Tx, job: JobId): Promise<void> {
  await tx.execute(sql`
    insert into job_wakes (job, wake_at, version) values (${job}, now(), 1)
    on conflict (job) do update set wake_at = now(), version = job_wakes.version + 1`);
}

export async function dropWake(db: Queryable, job: JobId): Promise<void> {
  await db.execute(sql`delete from job_wakes where job = ${job}`);
}

export async function hintJob(tx: Tx, job: JobId): Promise<void> {
  await tx.execute(sql`
    insert into job_wakes (job, wake_at, hinted_at, version) values (${job}, now(), now(), 1)
    on conflict (job) do update set wake_at = now(), hinted_at = now(), version = job_wakes.version + 1`);
}

export async function scheduleWake(db: Queryable, p: Pick<JobProgress, "job" | "wake">, next: Date | null): Promise<"settled" | "moved"> {
  const { rows } = await db.execute(sql`
    insert into job_wakes as w (job, wake_at, version)
    select ${p.job.id}::text, ${next?.toISOString() ?? null}::timestamptz, ${p.wake.version + 1}::bigint
    where (select coalesce(max(stream_version), 0) from events where stream = ${jobStream(p.job.id)}) = ${p.job.version}
    on conflict (job) do update set wake_at = excluded.wake_at, version = excluded.version where w.version = ${p.wake.version}
    returning job`);
  return rows.length > 0 ? "settled" : "moved";
}

export async function dueWakes(db: Queryable, now: Date, limit: number): Promise<{ job: JobId; wakeAt: Date }[]> {
  const { rows } = await db.execute<{ job: JobId; wake_at: string | Date }>(sql`
    select job, wake_at from job_wakes where wake_at <= ${now.toISOString()}::timestamptz order by wake_at, job limit ${limit}`);
  return rows.map((r) => ({ job: r.job, wakeAt: new Date(r.wake_at) }));
}

export async function kickJob(tasks: TaskStarter, job: JobId, reason: KickReason): Promise<{ runId: string } | null> {
  try {
    return await tasks.start("advanceJob", [{ job }], kickKey(job, reason));
  } catch (error) {
    console.error(JSON.stringify({ level: "warn", component: "reactor", msg: "kick failed; the wake row stays due", job, reason, error: String(error) }));
    return null;
  }
}

export const kickJobs = (tasks: TaskStarter, jobs: readonly JobId[], reason: KickReason) => Promise.all(jobs.map((job) => kickJob(tasks, job, reason)));

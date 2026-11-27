import type { JobId } from "@factory/core";
import { deliveryRecorded } from "@factory/events";
import type { Delivery, HintTargets } from "@factory/github";
import { sql } from "drizzle-orm";
import type { Db, Queryable } from "./pool";
import { append } from "./store";
import { DeliveryId, deliveryStream } from "./streams";
import { hintJob } from "./wakes";

/** deliveryRecorded caps its job list; a job past it still sees the change on its next poll. */
const MAX_HINTED = 500;

/** The jobs a delivery may concern, from projections only. A merged job has nothing left to read. */
async function jobsFor(db: Queryable, repo: string, t: HintTargets): Promise<JobId[]> {
  const shas = sql`array[${sql.join([...t.shas, ""].map((s) => sql`${s}`), sql`, `)}]::text[]`;
  const numbers = sql`array[${sql.join([...t.prNumbers, 0].map((n) => sql`${n}`), sql`, `)}]::int[]`;
  const branches = sql`array[${sql.join([...t.branches, ""].map((b) => sql`${b}`), sql`, `)}]::text[]`;
  const { rows } = await db.execute<{ id: JobId }>(sql`
    select id from jobs
    where repo = ${repo} and stage <> 'merged' and (
      pr_head = any(${shas}) or pr_number = any(${numbers})
      or (case when attempt > 1 then 'factory/' || key || '-a' || attempt else 'factory/' || key end) = any(${branches})
      or (${t.everyPrJob}::boolean and stage = 'pr'))
    order by id limit ${MAX_HINTED}`);
  return rows.map((r) => r.id);
}

/**
 * One transaction: append delivery.recorded on delivery:github:<guid>, keyed by the GUID, and hint each mapped job.
 * A redelivery repeats the GUID, so it records nothing and hints nothing. The payload never becomes job state.
 */
export async function recordDelivery(db: Db, d: Delivery, receivedAt: Date, clock: () => Date = () => new Date()): Promise<{ duplicate: boolean; jobs: JobId[] }> {
  const id = DeliveryId.parse(d.id);
  return db.transaction(async (tx) => {
    const jobs = d.repo && d.targets ? await jobsFor(tx, d.repo, d.targets) : [];
    const verdict = !d.targets ? "ignored" : jobs.length === 0 ? "no job" : `hinted ${jobs.length} ${jobs.length === 1 ? "job" : "jobs"}`;
    const payload = { event: d.name, verdict, jobs, ms: Math.max(0, clock().getTime() - receivedAt.getTime()), ...(d.reviewState ? { review_state: d.reviewState } : {}) };
    const key = `delivery:github:${id}`;
    const [recorded] = await append(tx, deliveryStream("github", id), [{ type: deliveryRecorded, source: "github", payload, idempotencyKey: key }]);
    if (!recorded?.inserted) return { duplicate: true, jobs: [] };
    for (const job of jobs) await hintJob(tx, job);
    return { duplicate: false, jobs };
  });
}

export interface RecentDelivery {
  id: string;
  event: string;
  verdict: string;
  jobs: number;
  ms: number | null;
  at: Date;
}

export async function recentDeliveries(db: Queryable, limit = 10): Promise<RecentDelivery[]> {
  const { rows } = await db.execute<{ stream: string; payload: unknown; created_at: string | Date }>(sql`
    select stream, payload, created_at from events where type = ${deliveryRecorded.type} and stream like 'delivery:github:%' order by seq desc limit ${limit}`);
  return rows.map((row) => {
    const p = deliveryRecorded.payload.parse(row.payload);
    return {
      id: row.stream.slice("delivery:github:".length),
      event: p.review_state ? `${p.event} (${p.review_state})` : p.event,
      verdict: p.verdict,
      jobs: p.jobs?.length ?? 0,
      ms: p.ms ?? null,
      at: new Date(row.created_at),
    };
  });
}

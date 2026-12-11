import { type ConnectedSource, type JobId, WATCH } from "@factory/core";
import { DELIVERY_JOBS_MAX, deliveryRecorded } from "@factory/events";
import type { Delivery, HintTargets } from "@factory/github";
import type { z } from "zod";
import { sql } from "drizzle-orm";
import type { Db, Queryable } from "./pool";
import { disableRepos } from "./repos";
import { append } from "./store";
import { DeliveryId, deliveryStream } from "./streams";
import { hintJob } from "./wakes";

export const ATTEMPT_BRANCH = sql`(case when attempt > 1 then 'factory/' || key || '-a' || attempt else 'factory/' || key end)`;

async function jobsFor(db: Queryable, repo: string, t: HintTargets): Promise<{ id: JobId; watched: boolean }[]> {
  const list = (values: readonly (string | number)[]) => sql`(select jsonb_array_elements_text(${JSON.stringify(values)}::jsonb))`;
  const { rows } = await db.execute<{ id: JobId; watched: boolean }>(sql`
    select id, stage = 'merged' as watched from jobs
    where repo = ${repo} and ((stage <> 'merged' and (
      pr_head in ${list(t.shas)} or pr_number::text in ${list(t.prNumbers)}
      or ${ATTEMPT_BRANCH} in ${list(t.branches)}
      or (${t.everyPrJob}::boolean and stage = 'pr')))
    or (stage = 'merged' and exists (
      select 1 from merges m where m.job = jobs.id and m.attempt = jobs.attempt and m.via = 'factory'
        and (m.watch_state is null and m.at > now() - make_interval(mins => ${WATCH.windowMs / 60_000 + 1}) or m.watch_state = 'retrying')
        and (m.sha in ${list(t.shas)} or ${t.everyPrJob}::boolean))))
    order by id limit ${DELIVERY_JOBS_MAX}`);
  return rows.map((r) => ({ id: r.id, watched: r.watched }));
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function verdictOf(d: Delivery, jobs: JobId[], sourceVerdict: string | null): string {
  if (d.lostRepos.length > 0) return `lost access to ${plural(d.lostRepos.length, "repo", "repos")}`;
  if (!d.targets) return sourceVerdict ?? "ignored";
  return jobs.length === 0 ? "no job" : `hinted ${plural(jobs.length, "job", "jobs")}`;
}

/**
 * `watched` names the hinted jobs that are merged and watching main, which the caller kicks on a coarser bucket.
 * `sourceVerdict` is what the caller made of a delivery that hints no job, such as a labeled issue.
 */
export async function recordDelivery(
  db: Db,
  d: Delivery,
  receivedAt: Date,
  clock: () => Date = () => new Date(),
  sourceVerdict: string | null = null,
): Promise<{ duplicate: boolean; jobs: JobId[]; watched: JobId[] }> {
  const id = DeliveryId.parse(d.id);
  return db.transaction(async (tx) => {
    const found = d.repo && d.targets ? await jobsFor(tx, d.repo, d.targets) : [];
    const jobs = found.map((j) => j.id);
    const watched = found.filter((j) => j.watched).map((j) => j.id);
    const verdict = verdictOf(d, jobs, sourceVerdict);
    const payload = { event: d.name, verdict, jobs, ms: Math.max(0, clock().getTime() - receivedAt.getTime()), ...(d.reviewState ? { review_state: d.reviewState } : {}) };
    if ((await recordSourceDelivery(tx, "github", id, payload)).duplicate) return { duplicate: true, jobs: [], watched: [] };
    for (const job of jobs) await hintJob(tx, job);
    // Only a first delivery disables: a late redelivery must not undo an owner who re-added access and enabled the repo since.
    await disableRepos(tx, d.lostRepos);
    return { duplicate: false, jobs, watched };
  });
}

export type DeliveryRecord = z.input<typeof deliveryRecorded.payload>;

export type DeliverySource = "github" | ConnectedSource;

/**
 * Dedupes a delivery by its id: the first record of an id reports `duplicate: false`, every later one `true`. That is all it
 * guarantees. A crash after this returns and before the caller acts drops that delivery id for good, so every caller needs a
 * recovery path that does not depend on a redelivery, such as the source's poll or the person acting again.
 */
export async function recordSourceDelivery(db: Queryable, source: DeliverySource, id: string, record: DeliveryRecord): Promise<{ duplicate: boolean }> {
  const delivery = DeliveryId.parse(id);
  const key = `delivery:${source}:${delivery}`;
  const [recorded] = await db.transaction((tx) => append(tx, deliveryStream(source, delivery), [{ type: deliveryRecorded, source, payload: record, idempotencyKey: key }]));
  return { duplicate: !recorded?.inserted };
}

export interface RecentDelivery {
  id: string;
  event: string;
  verdict: string;
  jobs: number;
  ms: number | null;
  at: Date;
}

export async function recentDeliveries(db: Queryable, source: DeliverySource, limit = 10): Promise<RecentDelivery[]> {
  const prefix = `delivery:${source}:`;
  const { rows } = await db.execute<{ stream: string; payload: unknown; created_at: string | Date }>(sql`
    select stream, payload, created_at from events where type = ${deliveryRecorded.type} and stream like ${`${prefix}%`} order by seq desc limit ${limit}`);
  return rows.map((row) => {
    const p = deliveryRecorded.payload.parse(row.payload);
    return {
      id: row.stream.slice(prefix.length),
      event: p.review_state ? `${p.event} (${p.review_state})` : p.event,
      verdict: p.verdict,
      jobs: p.jobs?.length ?? 0,
      ms: p.ms ?? null,
      at: new Date(row.created_at),
    };
  });
}

import type { JobId } from "@factory/core";
import { type Activity, activityOf, type LoggedFact } from "@factory/events";
import { type SQL, sql } from "drizzle-orm";
import { feedEventOf } from "./feed";
import type { Queryable } from "./pool";
import type { LogEvent } from "./read";
import { HUMAN_TYPE_LIST } from "./schema";

export type JobActivity = Activity & { job: JobId; title: string | null };

export interface ActivityPage {
  entries: JobActivity[];
  /** Every actor on the page, for resolveActors. */
  actors: string[];
  /** The `before` of the next page, or null on the last one. */
  next: number | null;
}

/** The newest human facts before `before`, one row past `limit` so the page knows whether another follows. */
export const activityQuery = ({ before, limit }: { before?: number | undefined; limit: number }): SQL => sql`
  select e.seq, e.tx::text as tx, e.stream, e.stream_version as "streamVersion", e.job, e.type, e.version, e.source,
         e.idempotency_key as "idempotencyKey", e.payload, e.created_at as "createdAt", j.title
  from events e left join jobs j on j.id = e.job
  where e.type in (${HUMAN_TYPE_LIST}) and e.job is not null ${before === undefined ? sql`` : sql`and e.seq < ${before}`}
  order by e.seq desc
  limit ${limit + 1}`;

/** The seq of the newest human fact, or 0: what /activity watches to know its first page changed. */
export async function newestActivity(db: Queryable): Promise<number> {
  const { rows } = await db.execute<{ seq: string | null }>(sql`select max(seq) as seq from events where type in (${HUMAN_TYPE_LIST}) and job is not null`);
  return Number(rows[0]?.seq ?? 0);
}

type Row =Omit<LogEvent, "seq" | "createdAt"> & { seq: string; createdAt: string; title: string | null };

export async function listActivity(db: Queryable, page: { before?: number | undefined; limit: number }): Promise<ActivityPage> {
  const { rows } = await db.execute<Row>(activityQuery(page));
  const shown = rows.slice(0, page.limit);
  const facts = shown.flatMap((raw): LoggedFact[] => {
    const { event } = feedEventOf({ ...raw, seq: Number(raw.seq), createdAt: new Date(raw.createdAt) });
    return event.type === "feed.unreadable" ? [] : [{ key: raw.seq, at: new Date(raw.createdAt).toISOString(), source: raw.source, event }];
  });
  const rowOf = new Map(shown.map((raw) => [raw.seq, raw]));
  const entries = activityOf(facts).map((a) => ({ ...a, job: rowOf.get(a.key)!.job as JobId, title: rowOf.get(a.key)!.title }));
  const last = rows.length > page.limit ? shown.at(-1) : undefined;
  return { entries, actors: [...new Set(entries.map((e) => e.actor))], next: last ? Number(last.seq) : null };
}

import type { JobId } from "@factory/core";
import { type Activity, activityOf, type LoggedFact } from "@factory/events";
import { type SQL, sql } from "drizzle-orm";
import { feedEventOf } from "./feed";
import type { Queryable } from "./pool";
import type { LogEvent } from "./read";
import { HUMAN_TYPE_LIST } from "./schema";

export interface ActivityPage {
  entries: Activity[];
  /** Every actor on the page, for resolveActors. */
  actors: string[];
  /** The `before` of the next page, or null on the last one. */
  next: number | null;
}

/** The newest human facts before `before`, one row past `limit` so the page knows whether another follows. */
export const activityQuery = ({ before, limit }: { before?: number; limit: number }): SQL => sql`
  select seq, tx::text as tx, stream, stream_version as "streamVersion", job, type, version, source,
         idempotency_key as "idempotencyKey", payload, created_at as "createdAt"
  from events
  where type in (${HUMAN_TYPE_LIST}) and job is not null ${before === undefined ? sql`` : sql`and seq < ${before}`}
  order by seq desc
  limit ${limit + 1}`;

export async function listActivity(db: Queryable, page: { before?: number; limit: number }): Promise<ActivityPage> {
  const { rows } = await db.execute<Omit<LogEvent, "seq" | "createdAt"> & { seq: string; createdAt: string }>(activityQuery(page));
  const facts = rows.slice(0, page.limit).flatMap((raw): LoggedFact[] => {
    const row: LogEvent = { ...raw, seq: Number(raw.seq), createdAt: new Date(raw.createdAt) };
    const { event } = feedEventOf(row);
    return event.type === "feed.unreadable" ? [] : [{ key: String(row.seq), at: row.createdAt.toISOString(), job: row.job as JobId, source: row.source, event }];
  });
  const entries = activityOf(facts);
  const last = rows.length > page.limit ? rows[page.limit - 1] : undefined;
  return { entries, actors: [...new Set(entries.map((e) => e.actor))], next: last ? Number(last.seq) : null };
}

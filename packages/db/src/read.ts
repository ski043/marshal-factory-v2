// Adapted from render-examples/software-factory (MIT, © 2026 Render Services, Inc.), app/db/read.ts@21ce196
import type { JobId } from "@factory/core";
import { and, asc, eq, gt, sql } from "drizzle-orm";
import type { Queryable } from "./pool";
import { events } from "./schema";

export interface LogEvent {
  seq: number;
  /** The writing transaction's id, as text. */
  tx: string;
  stream: string;
  streamVersion: number;
  job: string | null;
  type: string;
  version: number;
  source: string;
  idempotencyKey: string | null;
  payload: unknown;
  createdAt: Date;
}

export const EVENT_COLUMNS = {
  seq: events.seq,
  tx: events.tx,
  stream: events.stream,
  streamVersion: events.streamVersion,
  job: events.job,
  type: events.type,
  version: events.version,
  source: events.source,
  idempotencyKey: events.idempotencyKey,
  payload: events.payload,
  createdAt: events.createdAt,
} as const;

export async function readStream(db: Queryable, stream: string, afterVersion = 0, limit = 500): Promise<LogEvent[]> {
  return db
    .select(EVENT_COLUMNS)
    .from(events)
    .where(and(eq(events.stream, stream), gt(events.streamVersion, afterVersion)))
    .orderBy(asc(events.streamVersion))
    .limit(limit);
}

/** Where a reader of a job's events stopped: the last event it read. */
export interface JobCursor {
  tx: string;
  seq: number;
}

export const JOB_START: JobCursor = { tx: "0", seq: 0 };

/**
 * A job's events across all its streams, after the cursor. Events are ordered by writing
 * transaction, then seq, and an event is returned only once its transaction id is below the
 * oldest transaction still running. Every transaction that could still commit an earlier event
 * has then finished, so a reader that resumes from its cursor never skips an event that
 * committed late.
 */
export async function readJob(db: Queryable, job: JobId, after: JobCursor = JOB_START, limit = 500): Promise<LogEvent[]> {
  return db
    .select(EVENT_COLUMNS)
    .from(events)
    .where(
      and(
        eq(events.job, job),
        sql`(${events.tx}, ${events.seq}) > (${after.tx}::xid8, ${after.seq}::bigint)`,
        sql`${events.tx} < pg_snapshot_xmin(pg_current_snapshot())`,
      ),
    )
    .orderBy(asc(events.tx), asc(events.seq))
    .limit(limit);
}

/** The stream's last version, 0 when it is empty. */
export async function streamHead(db: Queryable, stream: string): Promise<number> {
  const [row] = await db.select({ head: sql<number>`coalesce(max(${events.streamVersion}), 0)::int` }).from(events).where(eq(events.stream, stream));
  return row?.head ?? 0;
}

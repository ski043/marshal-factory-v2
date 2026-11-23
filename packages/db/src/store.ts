// Adapted from render-examples/software-factory (MIT, © 2026 Render Services, Inc.), app/db/store.ts@21ce196
import type { JobId } from "@factory/core";
import { eq, sql } from "drizzle-orm";
import type { z } from "zod";
import type { EventSpec } from "./catalog";
import type { Tx } from "./pool";
import { project } from "./projections";
import { EVENT_COLUMNS, type LogEvent } from "./read";
import { events } from "./schema";
import { jobOfStream, parseStream } from "./streams";

export const MAX_PAYLOAD_BYTES = 256 * 1024;

export interface NewEvent<S extends z.ZodType = z.ZodType> {
  type: EventSpec<S>;
  /** Who wrote it, such as `workflows` or `web`. */
  source: string;
  payload: z.input<NoInfer<S>>;
  /** The job a turn or delivery event groups under; job and attempt streams name theirs. */
  job?: JobId;
  /** A second append with the same key inserts nothing and returns the first event. */
  idempotencyKey?: string;
}

export interface AppendOptions {
  /** The stream's version the caller read; the append fails with VersionConflict if anyone wrote since. */
  expectedVersion?: number | undefined;
}

export class VersionConflict extends Error {
  override readonly name = "VersionConflict";
  constructor(readonly stream: string) {
    super(`stream ${stream} is not at the expected version`);
  }
}

// A raw insert returns driver values; decode them as a select through EVENT_COLUMNS would.
type Row = Omit<LogEvent, "seq" | "createdAt"> & { seq: string; createdAt: string };
const decode = (row: Row): LogEvent => ({ ...row, seq: Number(row.seq), createdAt: new Date(row.createdAt) });

const insert = (stream: string, job: JobId | null, event: NewEvent, payload: string, expectedVersion: number | undefined) => sql`
  insert into events (stream, stream_version, job, type, version, source, idempotency_key, payload)
  select ${stream}::text, coalesce(max(stream_version), 0) + 1, ${job}::text, ${event.type.type}::text, ${event.type.version}::int,
         ${event.source}::text, ${event.idempotencyKey ?? null}::text, ${payload}::jsonb
  from events where stream = ${stream}::text
  having ${expectedVersion ?? null}::int is null or coalesce(max(stream_version), 0) = ${expectedVersion ?? null}::int
  on conflict (idempotency_key) do nothing
  returning seq, tx::text as tx, stream, stream_version as "streamVersion", job, type, version, source,
            idempotency_key as "idempotencyKey", payload, created_at as "createdAt"`;

/**
 * Appends events to one stream in order, each at the stream's next version, and applies the
 * projections in the same transaction. With expectedVersion, the first event must land right after
 * that version. Two appends racing for the same version both see it free; the unique
 * (stream, stream_version) index makes the second wait for the first and then fail, so exactly
 * one commits.
 */
export async function append(tx: Tx, stream: string, batch: readonly NewEvent[], { expectedVersion }: AppendOptions = {}): Promise<LogEvent[]> {
  const streamJob = jobOfStream(parseStream(stream));
  const appended: LogEvent[] = [];
  let expected = expectedVersion;
  for (const event of batch) {
    if (event.job && streamJob && event.job !== streamJob) throw new Error(`${event.type.type} names job ${event.job} on ${stream}`);
    const payload = JSON.stringify(event.type.payload.parse(event.payload));
    if (Buffer.byteLength(payload) > MAX_PAYLOAD_BYTES) throw new Error(`${event.type.type} payload is larger than ${MAX_PAYLOAD_BYTES / 1024} KB`);

    let rows: Row[];
    try {
      ({ rows } = await tx.execute<Row>(insert(stream, streamJob ?? event.job ?? null, event, payload, expected)));
    } catch (error) {
      if (isUniqueViolation(error, "events_stream_version")) throw new VersionConflict(stream);
      throw error;
    }
    const [row] = rows;
    const logged = row ? decode(row) : await existing(tx, stream, event);
    if (row) await project(tx, logged);
    appended.push(logged);
    expected = logged.streamVersion;
  }
  return appended;
}

/** The event an idempotency key already names, when the insert found one; otherwise someone wrote first. */
async function existing(tx: Tx, stream: string, event: NewEvent): Promise<LogEvent> {
  if (!event.idempotencyKey) throw new VersionConflict(stream);
  const [found] = await tx.select(EVENT_COLUMNS).from(events).where(eq(events.idempotencyKey, event.idempotencyKey));
  if (!found) throw new VersionConflict(stream);
  if (found.stream !== stream || found.type !== event.type.type) {
    throw new Error(`idempotency key ${event.idempotencyKey} already names a ${found.type} event on ${found.stream}`);
  }
  return found;
}

function isUniqueViolation(error: unknown, constraint: string): boolean {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    const pg = cause as { code?: string; constraint?: string };
    if (pg.code === "23505" && pg.constraint === constraint) return true;
  }
  return false;
}

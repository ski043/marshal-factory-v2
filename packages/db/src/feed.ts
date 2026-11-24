import { formatCursor, JOB_START, type JobCursor, type JobId, type TurnId } from "@factory/core";
import { specFor, type StoredEvent, type StreamKind } from "@factory/events";
import type { Queryable } from "./pool";
import { type LogEvent, readJob } from "./read";
import { parseStream } from "./streams";

/** One stored event as the dashboard sees it: parsed against its spec, so LogEvent never leaves packages/db. */
export interface FeedEvent {
  cursor: string;
  at: string;
  stream: StreamKind;
  /** The turn the event belongs to: its turn stream's, or the turn an attempt fact names. */
  turn: TurnId | null;
  streamVersion: number;
  event: StoredEvent;
}

export interface FeedPage {
  events: FeedEvent[];
  /** The last event's cursor, or the one read after when the page is empty. */
  cursor: JobCursor;
}

export function feedEventOf(row: LogEvent): FeedEvent {
  const spec = specFor(row.type);
  if (!spec) throw new Error(`${row.type} at ${row.stream}#${row.streamVersion} has no spec in this build`);
  const event = { type: spec.type, payload: spec.payload.parse(row.payload) } as StoredEvent;
  const key = parseStream(row.stream);
  const named = (event.payload as { turn_id?: TurnId }).turn_id;
  return {
    cursor: formatCursor(row),
    at: row.createdAt.toISOString(),
    stream: key.kind,
    turn: key.kind === "turn" ? key.turn : (named ?? null),
    streamVersion: row.streamVersion,
    event,
  };
}

export async function readJobFeed(db: Queryable, job: JobId, after: JobCursor = JOB_START, limit = 500): Promise<FeedPage> {
  const rows = await readJob(db, job, after, limit);
  const last = rows.at(-1);
  return { events: rows.map(feedEventOf), cursor: last ? { tx: last.tx, seq: last.seq } : after };
}

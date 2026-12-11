import { formatCursor, JOB_START, type JobCursor, type JobId, type TurnId } from "@factory/core";
import { specFor, type StoredEvent, type StreamKind } from "@factory/events";
import { z } from "zod";
import type { Queryable } from "./pool";
import { type LogEvent, readJob } from "./read";
import { parseStream } from "./streams";

export interface UnreadableEvent {
  type: "feed.unreadable";
  payload: { type: string; stream: string; reason: string };
}

export interface FeedEvent {
  cursor: string;
  at: string;
  stream: StreamKind;
  attempt: number | null;
  turn: TurnId | null;
  streamVersion: number;
  source: string;
  event: StoredEvent | UnreadableEvent;
}

export interface FeedPage {
  events: FeedEvent[];
  /** The last event's cursor, or the one read after when the page is empty. */
  cursor: JobCursor;
}

const REASON_MAX = 300;

function readEvent(row: LogEvent): StoredEvent | UnreadableEvent {
  const unreadable = (reason: string): UnreadableEvent => ({ type: "feed.unreadable", payload: { type: row.type, stream: row.stream, reason: reason.slice(0, REASON_MAX) } });
  const spec = specFor(row.type);
  if (!spec) return unreadable("its type has no spec in this build");
  const parsed = spec.payload.safeParse(row.payload);
  if (!parsed.success) return unreadable(`its payload fails the schema: ${z.prettifyError(parsed.error)}`);
  return { type: spec.type, payload: parsed.data } as StoredEvent;
}

export function feedEventOf(row: LogEvent): FeedEvent {
  const event = readEvent(row);
  const key = parseStream(row.stream);
  const named = (event.payload as { turn_id?: TurnId }).turn_id;
  return {
    cursor: formatCursor(row),
    at: row.createdAt.toISOString(),
    stream: key.kind,
    attempt: key.kind === "attempt" || key.kind === "command" ? key.attempt : null,
    turn: key.kind === "turn" ? key.turn : (named ?? null),
    streamVersion: row.streamVersion,
    source: row.source,
    event,
  };
}

export async function readJobFeed(db: Queryable, job: JobId, after: JobCursor = JOB_START, limit = 500): Promise<FeedPage> {
  const rows = await readJob(db, job, after, limit);
  const last = rows.at(-1);
  return { events: rows.map(feedEventOf), cursor: last ? { tx: last.tx, seq: last.seq } : after };
}

import type { JobId, TurnId } from "@factory/core";
import { lineRejected, type ParsedLine, specFor, type TurnEvent, TURN_SPECS } from "@factory/events";
import type { Queryable, Tx } from "./pool";
import { type LogEvent, streamHead } from "./read";
import { insertEvents } from "./store";
import { turnStream } from "./streams";

export interface TurnRow {
  seq: number;
  /** False when this seq was already stored; its effects then ran with the first insert. */
  inserted: boolean;
  createdAt: Date;
  event: TurnEvent;
}

const TURN_TYPES = new Set<string>(TURN_SPECS.map((spec) => spec.type));

export function turnEventOf(row: LogEvent): TurnEvent {
  const spec = specFor(row.type);
  if (!spec || !TURN_TYPES.has(spec.type)) throw new Error(`${row.type} at ${row.stream}#${row.streamVersion} is not a turn event`);
  return { type: spec.type, payload: spec.payload.parse(row.payload) } as TurnEvent;
}

const toEvent = (line: ParsedLine): TurnEvent =>
  line.kind === "event" ? line.event : { type: lineRejected.type, payload: { type: line.type, reason: line.reason, detail: line.detail } };

/**
 * The only writer of turn:<id>. Line seq is stored at stream version seq under the key
 * turn:<id>#<seq>: a repeated line hits the key and comes back with inserted false, and a skipped
 * line makes the next one a VersionConflict. Lines must be contiguous.
 */
export async function appendTurnLines(tx: Tx, ctx: { job: JobId; turn: TurnId }, lines: readonly ParsedLine[]): Promise<TurnRow[]> {
  const stream = turnStream(ctx.turn);
  const rows: TurnRow[] = [];
  let previous: number | null = null;
  for (const line of lines) {
    if (previous !== null && line.seq !== previous + 1) throw new Error(`turn lines must be contiguous: ${previous} then ${line.seq}`);
    previous = line.seq;
    const event = toEvent(line);
    const spec = specFor(event.type);
    if (!spec) throw new Error(`${event.type} has no spec`);
    const [stored] = await insertEvents(tx, stream, [{ type: spec, source: "driver", payload: event.payload, job: ctx.job, idempotencyKey: `${stream}#${line.seq}` }], {
      expectedVersion: line.seq - 1,
    });
    if (!stored) throw new Error(`no row for ${stream}#${line.seq}`);
    rows.push({ seq: stored.streamVersion, inserted: stored.inserted, createdAt: stored.createdAt, event: turnEventOf(stored) });
  }
  return rows;
}

export const turnHead = (db: Queryable, turn: TurnId) => streamHead(db, turnStream(turn));

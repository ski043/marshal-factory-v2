import { z } from "zod";
import { SUMMARY_MAX, clip } from "./limits";
import { type AgentEvent, lineSpecFor } from "./registry";

export const LINE_VERSION = 1;
/** Below the store's 256 KiB payload cap, so any line the driver writes can be stored. */
export const MAX_LINE_BYTES = 200_000;

export type ParsedLine =
  | { kind: "event"; seq: number; event: AgentEvent }
  | { kind: "rejected"; seq: number; type: string; reason: "unknown_type" | "bad_payload"; detail: string };

export type LineProtocolErrorCode = "non_ascii" | "oversize" | "bad_json" | "bad_envelope" | "version" | "bad_event";

/** A line whose envelope can't be trusted, so neither can the numbering after it. */
export class LineProtocolError extends Error {
  override readonly name = "LineProtocolError";
  constructor(
    readonly code: LineProtocolErrorCode,
    detail: string,
  ) {
    super(`${code}: ${detail}`);
  }
}

const NOT_PRINTABLE_ASCII = /[^\x20-\x7e]/g;
const escape = (c: string) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`;

/** Escaped to printable ASCII, so its length is its byte count. */
export function encodeLine(seq: number, at: Date, event: AgentEvent): string {
  const spec = lineSpecFor(event.type);
  if (!spec) throw new LineProtocolError("bad_event", `${event.type} is not a line event`);
  const payload = spec.payload.safeParse(event.payload);
  if (!payload.success) throw new LineProtocolError("bad_event", `${event.type}: ${z.prettifyError(payload.error)}`);
  const line = JSON.stringify({ v: LINE_VERSION, seq, at: at.toISOString(), type: event.type, p: payload.data }).replace(NOT_PRINTABLE_ASCII, escape);
  if (line.length > MAX_LINE_BYTES) throw new LineProtocolError("oversize", `${event.type} line is ${line.length} bytes`);
  return line;
}

const NOT_JSONB = /\0|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/** Postgres jsonb refuses NUL and unpaired surrogates, so one such string would wedge the stream at its line. */
function storable(value: unknown): unknown {
  if (typeof value === "string") return value.replace(NOT_JSONB, "\ufffd");
  if (Array.isArray(value)) return value.map(storable);
  if (typeof value === "object" && value !== null) return Object.fromEntries(Object.entries(value).map(([k, v]) => [storable(k), storable(v)]));
  return value;
}

const Envelope = z.strictObject({
  v: z.number().int(),
  seq: z.number().int().positive(),
  at: z.iso.datetime({ offset: true }),
  type: z.string().min(1).max(64),
  p: z.custom<Record<string, unknown>>((p) => typeof p === "object" && p !== null && !Array.isArray(p), "expected an object"),
});

/** An unknown type or payload is rejected, not thrown, so the ingester keeps the numbering dense. */
export function parseLine(raw: string): ParsedLine {
  if (raw.length > MAX_LINE_BYTES) throw new LineProtocolError("oversize", `line is ${raw.length} bytes`);
  const bad = raw.search(NOT_PRINTABLE_ASCII);
  if (bad !== -1) throw new LineProtocolError("non_ascii", `code unit 0x${raw.charCodeAt(bad).toString(16)} at ${bad}`);
  let json: unknown;
  try {
    json = storable(JSON.parse(raw));
  } catch (error) {
    throw new LineProtocolError("bad_json", (error as Error).message);
  }
  const envelope = Envelope.safeParse(json);
  if (!envelope.success) throw new LineProtocolError("bad_envelope", z.prettifyError(envelope.error));
  const { v, seq, type, p } = envelope.data;
  if (v !== LINE_VERSION) throw new LineProtocolError("version", `v ${v}, this build reads ${LINE_VERSION}`);

  const spec = lineSpecFor(type);
  if (!spec) return { kind: "rejected", seq, type, reason: "unknown_type", detail: `${type} is not a line event` };
  const payload = spec.payload.safeParse(p);
  if (!payload.success) return { kind: "rejected", seq, type, reason: "bad_payload", detail: clip(z.prettifyError(payload.error), SUMMARY_MAX) };
  return { kind: "event", seq, event: { type: spec.type, payload: payload.data } as AgentEvent };
}

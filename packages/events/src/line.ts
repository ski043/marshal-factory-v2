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

/**
 * One line of a driver log, without its newline. Every UTF-16 unit outside 0x20..0x7E is escaped,
 * so the line is printable ASCII and its length is its byte count. Throws if `event` breaks its spec.
 */
export function encodeLine(seq: number, at: Date, event: AgentEvent): string {
  const spec = lineSpecFor(event.type);
  if (!spec) throw new LineProtocolError("bad_event", `${event.type} is not a line event`);
  const payload = spec.payload.safeParse(event.payload);
  if (!payload.success) throw new LineProtocolError("bad_event", `${event.type}: ${z.prettifyError(payload.error)}`);
  const line = JSON.stringify({ v: LINE_VERSION, seq, at: at.toISOString(), type: event.type, p: payload.data }).replace(NOT_PRINTABLE_ASCII, escape);
  if (line.length > MAX_LINE_BYTES) throw new LineProtocolError("oversize", `${event.type} line is ${line.length} bytes`);
  return line;
}

const Envelope = z.strictObject({
  v: z.number().int(),
  seq: z.number().int().positive(),
  at: z.iso.datetime({ offset: true }),
  type: z.string().min(1).max(64),
  p: z.custom<Record<string, unknown>>((p) => typeof p === "object" && p !== null && !Array.isArray(p), "expected an object"),
});

/**
 * A broken envelope throws LineProtocolError. A good envelope whose type or payload this build doesn't
 * accept is `rejected`, so the ingester can store it as line.rejected and keep the numbering dense.
 */
export function parseLine(raw: string): ParsedLine {
  if (raw.length > MAX_LINE_BYTES) throw new LineProtocolError("oversize", `line is ${raw.length} bytes`);
  const bad = raw.search(NOT_PRINTABLE_ASCII);
  if (bad !== -1) throw new LineProtocolError("non_ascii", `code unit 0x${raw.charCodeAt(bad).toString(16)} at ${bad}`);
  let json: unknown;
  try {
    json = JSON.parse(raw);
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

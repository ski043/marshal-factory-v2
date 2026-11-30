import type { Readable, Writable } from "node:stream";
import { z } from "zod";
import type { RequestId } from "./core";
import { TURN_LIMITS } from "./limits";

/** Unknown requests (fs/*, terminal/*) are answered in this file: the driver advertises neither. */
export type AcpIncoming =
  | { kind: "response"; id: RequestId; result: unknown }
  | { kind: "error"; id: RequestId; error: AcpError }
  | { kind: "update"; update: unknown }
  | { kind: "notification"; method: string; params: unknown }
  | { kind: "permission"; id: RequestId; toolCall: unknown; options: unknown };

export type AcpError = { code: number | null; message: string; data: unknown };

export type FrameTap = (dir: "in" | "out", frame: unknown) => void;

const Id = z.union([z.number(), z.string()]);
const Frame = z.object({
  id: Id.optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.object({ message: z.string().optional(), code: z.number().optional(), data: z.unknown().optional() }).optional(),
});

export class AcpConnection {
  constructor(
    private readonly stdin: Writable,
    stdout: Readable,
    private readonly onMessage: (message: AcpIncoming) => void,
    private readonly tap: FrameTap = () => {},
  ) {
    readLines(stdout, TURN_LIMITS.acpLineBytes, (line) => this.receive(line));
  }

  request(id: RequestId, method: string, params: unknown): void {
    this.send({ jsonrpc: "2.0", id, method, params });
  }

  notify(method: string, params: unknown): void {
    this.send({ jsonrpc: "2.0", method, params });
  }

  respond(id: RequestId, result: unknown): void {
    this.send({ jsonrpc: "2.0", id, result });
  }

  private send(frame: object): void {
    this.tap("out", frame);
    if (this.stdin.writable) this.stdin.write(`${JSON.stringify(frame)}\n`);
  }

  private receive(line: string): void {
    if (line.trim() === "") return;
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch {
      process.stderr.write(`agent wrote a non-JSON line of ${line.length} characters\n`);
      return;
    }
    this.tap("in", json);
    const message = classify(json);
    if (message?.kind === "unsupported") this.send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `${message.method} is not supported by this client` } });
    else if (message) this.onMessage(message);
  }
}

export function readLines(input: Readable, maxBytes: number, onLine: (line: string) => void): void {
  let parts: Buffer[] = [];
  let size = 0;
  const flush = () => {
    if (size > maxBytes) process.stderr.write(`agent wrote a line of ${size} bytes, past the ${maxBytes} byte cap; dropped\n`);
    else onLine(Buffer.concat(parts).toString("utf8").replace(/\r$/, ""));
    parts = [];
    size = 0;
  };
  input.on("data", (chunk: Buffer) => {
    for (let at = 0; at < chunk.length; ) {
      const newline = chunk.indexOf(0x0a, at);
      const end = newline === -1 ? chunk.length : newline;
      size += end - at;
      if (size <= maxBytes) parts.push(chunk.subarray(at, end));
      else parts = [];
      if (newline === -1) break;
      flush();
      at = newline + 1;
    }
  });
  input.on("end", () => {
    if (size > 0) flush();
  });
}

export function classify(json: unknown): AcpIncoming | { kind: "unsupported"; id: RequestId; method: string } | null {
  const frame = Frame.safeParse(json);
  if (!frame.success) return null;
  const { id, method, params, result, error } = frame.data;
  if (method === undefined) {
    if (id === undefined) return null;
    return error ? { kind: "error", id, error: { code: error.code ?? null, message: error.message ?? `error ${error.code ?? "?"}`, data: error.data ?? null } } : { kind: "response", id, result };
  }
  if (id === undefined) return method === "session/update" ? { kind: "update", update: (params as { update?: unknown } | undefined)?.update } : { kind: "notification", method, params };
  if (method === "session/request_permission") {
    const p = (params ?? {}) as { toolCall?: unknown; options?: unknown };
    return { kind: "permission", id, toolCall: p.toolCall, options: p.options };
  }
  return { kind: "unsupported", id, method };
}

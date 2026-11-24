import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { z } from "zod";
import type { RequestId } from "./core";

/** What arrives from the agent, sorted by JSON-RPC shape. Unknown requests (fs/*, terminal/*) are answered here, since the driver advertises neither. */
export type AcpIncoming =
  | { kind: "response"; id: RequestId; result: unknown }
  | { kind: "error"; id: RequestId; message: string }
  | { kind: "update"; update: unknown }
  | { kind: "permission"; id: RequestId; toolCall: unknown; options: unknown };

export type FrameTap = (dir: "in" | "out", frame: unknown) => void;

const Id = z.union([z.number(), z.string()]);
const Frame = z.object({
  id: Id.optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.object({ message: z.string().optional(), code: z.number().optional() }).optional(),
});

/** Newline-delimited JSON-RPC 2.0 over the agent's stdio: the ACP transport. */
export class AcpConnection {
  constructor(
    private readonly stdin: Writable,
    stdout: Readable,
    private readonly onMessage: (message: AcpIncoming) => void,
    private readonly tap: FrameTap = () => {},
  ) {
    createInterface({ input: stdout, crlfDelay: Infinity }).on("line", (line) => this.receive(line));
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
      process.stderr.write(`agent wrote a non-JSON line: ${line.slice(0, 200)}\n`);
      return;
    }
    this.tap("in", json);
    const message = classify(json);
    if (message?.kind === "unsupported") this.send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `${message.method} is not supported by this client` } });
    else if (message) this.onMessage(message);
  }
}

/** Sorts one frame from the agent by its JSON-RPC shape. Null for frames the driver ignores (other notifications, junk). */
export function classify(json: unknown): AcpIncoming | { kind: "unsupported"; id: RequestId; method: string } | null {
  const frame = Frame.safeParse(json);
  if (!frame.success) return null;
  const { id, method, params, result, error } = frame.data;
  if (method === undefined) {
    if (id === undefined) return null;
    return error ? { kind: "error", id, message: error.message ?? `error ${error.code ?? "?"}` } : { kind: "response", id, result };
  }
  if (id === undefined) return method === "session/update" ? { kind: "update", update: (params as { update?: unknown } | undefined)?.update } : null;
  if (method === "session/request_permission") {
    const p = (params ?? {}) as { toolCall?: unknown; options?: unknown };
    return { kind: "permission", id, toolCall: p.toolCall, options: p.options };
  }
  return { kind: "unsupported", id, method };
}

import { createServer, type Socket } from "node:net";
import { z } from "zod";
import { REPORT_REQUEST_MAX_BYTES, ReportRequest, type ReportReply } from "../protocol";
import { TURN_LIMITS } from "./limits";

export interface ReportServer {
  /** Stops listening and drops every connection still open, answered or not. */
  close(): Promise<void>;
}

type ReportLimits = { readMs: number; maxBytes: number; maxConnections: number };

const LIMITS: ReportLimits = { readMs: 5_000, maxBytes: REPORT_REQUEST_MAX_BYTES, maxConnections: TURN_LIMITS.reportConnections };

/** The path is relative to the process's cwd: sun_path holds 104 to 108 bytes, less than a long turn directory. */
export function serveReports(path: string, onRequest: (request: ReportRequest, reply: (r: ReportReply) => void) => void, limits = LIMITS): Promise<ReportServer> {
  const open = new Set<Socket>();
  const server = createServer((socket) => {
    if (open.size >= limits.maxConnections) {
      socket.on("error", () => socket.destroy());
      socket.end(`${JSON.stringify({ ok: false, error: `more than ${limits.maxConnections} reports are open at once` } satisfies ReportReply)}\n`, () => socket.destroy());
      return;
    }
    open.add(socket);
    const deadline = setTimeout(() => socket.destroy(), limits.readMs);
    socket.on("close", () => {
      clearTimeout(deadline);
      open.delete(socket);
    });
    let buffered = "";
    let reading = true;
    let answered = false;
    const reply = (r: ReportReply) => {
      if (answered) return;
      answered = true;
      reading = false;
      socket.end(`${JSON.stringify(r)}\n`, () => socket.destroy());
    };
    socket.setEncoding("utf8");
    socket.on("error", () => socket.destroy());
    socket.on("data", (data: string) => {
      if (!reading) return;
      buffered += data;
      const end = buffered.indexOf("\n");
      if (end > limits.maxBytes || (end === -1 && buffered.length > limits.maxBytes)) return reply({ ok: false, error: `request is larger than ${limits.maxBytes} bytes` });
      if (end === -1) return;
      reading = false;
      clearTimeout(deadline);
      handle(buffered.slice(0, end), reply, onRequest);
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => {
      server.off("error", reject);
      server.on("error", (error) => process.stderr.write(`report socket: ${error.message}\n`));
      resolve({
        close: () => {
          const closed = new Promise<void>((done) => server.close(() => done()));
          for (const socket of open) socket.destroy();
          return closed;
        },
      });
    });
  });
}

function handle(line: string, reply: (r: ReportReply) => void, onRequest: (request: ReportRequest, reply: (r: ReportReply) => void) => void) {
  let json: unknown;
  try {
    json = JSON.parse(line);
  } catch {
    return reply({ ok: false, error: "request is not JSON" });
  }
  const request = ReportRequest.safeParse(json);
  if (!request.success) return reply({ ok: false, error: z.prettifyError(request.error) });
  onRequest(request.data, reply);
}

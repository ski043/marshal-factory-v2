import { createServer, type Server } from "node:net";
import { z } from "zod";
import { REPORT_REQUEST_MAX_BYTES, ReportRequest, type ReportReply } from "../protocol";

/**
 * Serves the report tools on a Unix socket: one JSON line in, one JSON line out, per connection.
 * The request is parsed here, at the boundary; only a valid one reaches `onRequest`.
 * The path is relative to the process's cwd: sun_path holds 104 to 108 bytes, less than a long turn directory.
 */
export function serveReports(path: string, onRequest: (request: ReportRequest, reply: (r: ReportReply) => void) => void): Promise<Server> {
  const server = createServer((socket) => {
    let buffered = "";
    let answered = false;
    const reply = (r: ReportReply) => {
      if (answered) return;
      answered = true;
      socket.end(`${JSON.stringify(r)}\n`);
    };
    socket.setEncoding("utf8");
    socket.on("error", () => socket.destroy());
    socket.on("data", (data: string) => {
      if (answered) return;
      buffered += data;
      const end = buffered.indexOf("\n");
      if (end === -1) {
        if (buffered.length > REPORT_REQUEST_MAX_BYTES) reply({ ok: false, error: `request is larger than ${REPORT_REQUEST_MAX_BYTES} bytes` });
        return;
      }
      handle(buffered.slice(0, end), reply, onRequest);
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => resolve(server));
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

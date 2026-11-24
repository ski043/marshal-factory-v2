import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const [toolPidFile] = process.argv.slice(2);
if (!toolPidFile) throw new Error("usage: stubborn-agent.ts <tool-pid-file>");

process.on("SIGTERM", () => {});
const send = (id: unknown, result: unknown) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);

createInterface({ input: process.stdin }).on("line", (line) => {
  const frame = JSON.parse(line) as { id?: unknown; method?: string };
  switch (frame.method) {
    case "initialize":
      return send(frame.id, { protocolVersion: 1, agentInfo: { version: "stubborn" }, agentCapabilities: {} });
    case "session/new":
      return send(frame.id, { sessionId: "s1" });
    case "session/set_mode":
      return send(frame.id, {});
    case "session/prompt": {
      const tool = spawn("sleep", ["300"], { detached: true, stdio: "ignore" });
      writeFileSync(toolPidFile, String(tool.pid));
      return;
    }
  }
});

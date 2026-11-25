import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const [envFile] = process.argv.slice(2);
if (!envFile) throw new Error("usage: env-agent.ts <env-file>");
writeFileSync(envFile, JSON.stringify(process.env));

const send = (id: unknown, result: unknown) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);

createInterface({ input: process.stdin }).on("line", (line) => {
  const frame = JSON.parse(line) as { id?: unknown; method?: string };
  if (frame.method === "initialize") send(frame.id, { protocolVersion: 1, agentInfo: { version: "env" }, agentCapabilities: {} });
  else if (frame.method === "session/new") send(frame.id, { sessionId: "s1" });
  else if (frame.method === "session/prompt") send(frame.id, { stopReason: "end_turn" });
  else if (frame.id !== undefined) send(frame.id, {});
});

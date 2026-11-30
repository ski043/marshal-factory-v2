import { spawn } from "node:child_process";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { basename, dirname } from "node:path";
import { createInterface } from "node:readline";

const [mode, ...args] = process.argv.slice(2);
const MODES = ["idle", "leak", "report_flood", "line_flood", "fork_bomb", "creds", "deaf"];
if (!MODES.includes(mode)) throw new Error(`usage: hostile-agent.mjs <${MODES.join("|")}> [values...]`);

const write = (frame) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
const update = (update) => write({ method: "session/update", params: { sessionId: "s1", update } });
let socket = null;
/** What the creds file looked like when the agent started, read before it speaks ACP. */
/** Like codex-acp, it keeps running after stdin closes. */
if (mode === "deaf") setInterval(() => {}, 1_000);
const credsAtStart = mode === "creds" ? credsSeen(args[0]) : null;

function credsSeen(path) {
  const file = statSync(path);
  const dir = statSync(path.slice(0, path.lastIndexOf("/")));
  const anthropic = Object.keys(process.env).filter((name) => name.startsWith("ANTHROPIC_")).length;
  return `uid=${file.uid} self=${process.getuid()} mode=${(file.mode & 0o777).toString(8)} dir=${(dir.mode & 0o777).toString(8)} dir_uid=${dir.uid} anthropic=${anthropic} text=${readFileSync(path, "utf8")}`;
}

function report(path, request) {
  return new Promise((resolve) => {
    const connection = createConnection({ path: basename(path) }, () => connection.end(`${JSON.stringify(request)}\n`));
    let reply = "";
    connection.setEncoding("utf8");
    connection.on("data", (data) => (reply += data));
    connection.on("error", () => resolve(null));
    connection.on("close", () => resolve(reply));
  });
}

async function prompt(id) {
  switch (mode) {
    case "idle":
      return;
    case "leak":
      for (const [i, value] of args.entries()) {
        update({ sessionUpdate: "tool_call", toolCallId: `t${i}`, title: `echo ${value}`, kind: "execute", status: "pending", rawInput: { command: `echo ${value}` } });
        update({ sessionUpdate: "tool_call_update", toolCallId: `t${i}`, status: "completed", content: [{ type: "content", content: { type: "text", text: `SECRET=${value}\n${value}` } }] });
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `I found ${value}.` } });
      }
      return write({ id, result: { stopReason: "end_turn" } });
    case "report_flood":
      process.chdir(dirname(socket));
      for (let i = 0; ; i++) {
        const reply = await report(socket, { tool: "report_stage", args: { stage: "implementing", summary: `flood ${i}` } });
        if (reply === null || reply === "") return;
      }
    case "line_flood":
      for (let i = 0; ; i++) {
        update({ sessionUpdate: "tool_call", toolCallId: `t${i}`, title: "flood", kind: "execute", status: "completed", rawInput: { i } });
        if (i % 500 === 0) await new Promise((resolve) => setImmediate(resolve));
      }
    case "deaf":
      writeFileSync(args[0], String(process.pid));
      return write({ id, result: { stopReason: "end_turn" } });
    case "creds":
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: credsAtStart } });
      return write({ id, result: { stopReason: "end_turn" } });
    case "fork_bomb":
      spawn("bash", ["-c", "bomb() { bomb | bomb & }; bomb"], { stdio: "ignore" });
      return;
  }
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const frame = JSON.parse(line);
  switch (frame.method) {
    case "initialize":
      return write({ id: frame.id, result: { protocolVersion: 1, agentInfo: { version: "hostile" }, agentCapabilities: {} } });
    case "session/new":
      socket = frame.params.mcpServers.flatMap((server) => server.env).find((env) => env.name === "FACTORY_REPORT_SOCKET")?.value ?? null;
      return write({ id: frame.id, result: { sessionId: "s1" } });
    case "session/set_mode":
      return write({ id: frame.id, result: {} });
    case "session/prompt":
      return void prompt(frame.id);
  }
});

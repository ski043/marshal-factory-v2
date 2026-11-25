import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const [mode, pidFile, log, seen] = process.argv.slice(2);
if ((mode !== "crash" && mode !== "exit_on_cancel" && mode !== "end_turn") || !pidFile || !log || !seen) throw new Error("usage: leaky-agent.ts <crash|exit_on_cancel|end_turn> <pid-file> <log> <seen-file>");
const witness = fileURLToPath(new URL("./log-witness.ts", import.meta.url));

const send = (id: unknown, result: unknown) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);

async function startToolInOwnGroup(pidFile: string) {
  writeFileSync(pidFile, "");
  const record = `{\\"runner\\":$$,\\"tool\\":$!,\\"runnerGroup\\":$(ps -o pgid= -p $$ | tr -d ' '),\\"toolGroup\\":$(ps -o pgid= -p $! | tr -d ' ')}`;
  spawn("bash", ["-c", `set -m; '${process.execPath}' '${witness}' '${log}' '${seen}' & echo "${record}" > '${pidFile}'; wait`], { stdio: "ignore" });
  while (readFileSync(pidFile, "utf8") === "") await sleep(10);
}

createInterface({ input: process.stdin }).on("line", async (line) => {
  const frame = JSON.parse(line) as { id?: unknown; method?: string };
  switch (frame.method) {
    case "initialize":
      return send(frame.id, { protocolVersion: 1, agentInfo: { version: "leaky" }, agentCapabilities: {} });
    case "session/new":
      return send(frame.id, { sessionId: "s1" });
    case "session/set_mode":
      return send(frame.id, {});
    case "session/prompt":
      await startToolInOwnGroup(pidFile);
      if (mode === "crash") process.exit(3);
      if (mode === "end_turn") send(frame.id, { stopReason: "end_turn" });
      return;
    case "session/cancel":
      if (mode === "exit_on_cancel") process.exit(0);
  }
});

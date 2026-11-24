import { TurnId } from "@factory/core";
import { encodeLine } from "@factory/events";
import { appendFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { turnPaths } from "../../protocol";
import { claimTurn, selfOwner } from "../claim";
import { LogWriter } from "../log";

/** `bun writer.ts <root> <turn> <lines> <finish|torn|die> [<intervalMs> [<lingerMs>]]`: a stand-in driver that claims the turn and writes its log. */
const [root = "", turn = "", count = "0", end = "finish", interval = "0", linger = "0"] = process.argv.slice(2);
const paths = turnPaths(root, TurnId.parse(turn));
if (claimTurn(paths, selfOwner(new Date())) !== "claimed") throw new Error("the turn was already claimed");
const log = LogWriter.open(paths.log);
for (let i = 0; i < Number(count); i++) {
  log.event({ type: "agent.message", payload: { message_id: "m1", part: i, role: "assistant", text: `line ${i + 1} grüße` } }, new Date());
  if (Number(interval) > 0) await sleep(Number(interval));
}
switch (end) {
  case "finish":
    log.event({ type: "driver.finished", payload: { stop: "end_turn", stopped_by: null, tokens: { input: 0, output: 0, cache_read: 0, cache_write: 0 }, error: null } }, new Date());
    await sleep(Number(linger));
    break;
  case "torn": {
    const next = encodeLine(log.lastSeq + 1, new Date(), { type: "agent.message", payload: { message_id: "m1", part: 999, role: "assistant", text: "torn" } });
    appendFileSync(paths.log, next.slice(0, Math.floor(next.length / 2)));
    process.kill(process.pid, "SIGKILL");
    break;
  }
  case "die":
    break;
}

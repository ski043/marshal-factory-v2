import { afterAll, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { running } from "./fixtures/root";
import { type Kill, stopAgent } from "./processes";

const dir = mkdtempSync(`${tmpdir()}/processes-`);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("a stop whose agent group is already gone at SIGKILL still kills the tool in its own process group", async () => {
  const toolPidFile = `${dir}/tool.pid`;
  const agent = spawn("bash", ["-c", `trap '' TERM HUP; set -m; sleep 300 & echo $! > '${toolPidFile}'; set +m; exec sleep 300`], { detached: true, stdio: "ignore" });
  const pgid = agent.pid as number;
  while (!existsSync(toolPidFile) || readFileSync(toolPidFile, "utf8") === "") await sleep(20);
  const tool = Number(readFileSync(toolPidFile, "utf8"));
  expect(running(tool)).toBe(true);

  const vanishesBeforeKill: Kill = (pid, signal) => {
    process.kill(pid, signal);
    if (pid === -pgid && signal === "SIGKILL") throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
  };
  expect(await stopAgent({ pgid, uid: null }, 200, vanishesBeforeKill)).toEqual({ group: "terminated", strays: 1 });
  expect(running(tool)).toBe(false);
});

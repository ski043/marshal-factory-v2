import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { agentLimits, prlimitArgs, TURN_LIMITS } from "./limits";

const procLimits = (rows: { processes: string; fileSize: string; openFiles: string }) => `Limit                     Soft Limit           Hard Limit           Units
Max cpu time              unlimited            unlimited            seconds
Max file size             ${rows.fileSize.padEnd(20)} ${rows.fileSize.padEnd(20)} bytes
Max processes             ${rows.processes.padEnd(20)} ${rows.processes.padEnd(20)} processes
Max open files            1024                 ${rows.openFiles.padEnd(20)} files
`;

test("a hard limit below a target lowers that limit, soft and hard, and an unlimited or higher one keeps the target", () => {
  const limits = agentLimits(procLimits({ processes: "unlimited", fileSize: "unlimited", openFiles: "4096" }));
  expect(limits).toEqual({ nproc: TURN_LIMITS.agentTasks, fsize: TURN_LIMITS.agentFileBytes, nofile: 4096 });
  expect(prlimitArgs(limits)).toEqual([`--nproc=${TURN_LIMITS.agentTasks}:${TURN_LIMITS.agentTasks}`, `--fsize=${TURN_LIMITS.agentFileBytes}:${TURN_LIMITS.agentFileBytes}`, "--nofile=4096:4096"]);
  expect(agentLimits(procLimits({ processes: "1000000", fileSize: "100", openFiles: "1048576" }))).toEqual({ nproc: TURN_LIMITS.agentTasks, fsize: 100, nofile: TURN_LIMITS.agentOpenFiles });
});

test("limits it can't read fall back to the targets", () => {
  expect(agentLimits("")).toEqual({ nproc: TURN_LIMITS.agentTasks, fsize: TURN_LIMITS.agentFileBytes, nofile: TURN_LIMITS.agentOpenFiles });
});

test("base.sh's verify runs the agent's prlimit wrapper with the driver's targets", () => {
  const script = readFileSync(new URL("../../../sandbox/provision/base.sh", import.meta.url), "utf8");
  const pin = (name: string) => Number(new RegExp(`^${name}=(\\d+)$`, "m").exec(script)?.[1]);
  expect({ nproc: pin("AGENT_TASKS"), fsize: pin("AGENT_FILE_BYTES"), nofile: pin("AGENT_OPEN_FILES") }).toEqual(agentLimits(""));
});

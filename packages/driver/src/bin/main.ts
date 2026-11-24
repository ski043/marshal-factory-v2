import { TurnId } from "@factory/core";
import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  AgentPid,
  DRIVER_PROTOCOL,
  FOLLOW_EXIT,
  type ReapResult,
  rootOfBundle,
  START_WAIT_MS,
  type StartResult,
  TurnInput,
  type TurnPaths,
  turnPaths,
} from "../protocol";
import { claimTurn, ownerState, selfOwner } from "./claim";
import { CLAUDE, type HarnessProfile } from "./claude";
import { follow } from "./follow";
import { LogWriter } from "./log";
import { type AgentUser, runDriver } from "./shell";

const driverPath = process.argv[1] as string;
const root = rootOfBundle(driverPath);
const [command, turnArg, ...flags] = process.argv.slice(2);

const flag = (name: string) => {
  const at = flags.indexOf(name);
  const value = at === -1 ? undefined : flags[at + 1];
  if (value === undefined || !/^\d+$/.test(value)) throw new Error(`missing or invalid ${name}`);
  return Number(value);
};

function readInput(paths: TurnPaths): TurnInput | "missing" | { invalid: string } {
  let raw: string;
  try {
    raw = readFileSync(paths.input, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw error;
  }
  const input = TurnInput.safeParse(JSON.parse(raw));
  return input.success ? input.data : { invalid: input.error.message.slice(0, 1_000) };
}

const HEAD_TYPE = /^\{"v":1,"seq":\d+,"at":"[^"]*","type":"([a-z_.]+)"/;

/** Whether the last complete line of the log is driver.finished. A torn tail after it can't exist: nothing follows the terminal line. */
function endsWithTerminal(log: string): boolean {
  if (!existsSync(log)) return false;
  const size = statSync(log).size;
  const length = Math.min(size, 256 * 1024);
  const tail = Buffer.alloc(length);
  const fd = openSync(log, "r");
  try {
    readSync(fd, tail, 0, length, size - length);
  } finally {
    closeSync(fd);
  }
  const text = tail.toString("latin1");
  const complete = text.slice(0, text.lastIndexOf("\n"));
  return HEAD_TYPE.exec(complete.slice(complete.lastIndexOf("\n") + 1))?.[1] === "driver.finished";
}

async function start(paths: TurnPaths): Promise<StartResult> {
  const input = readInput(paths);
  if (input === "missing") return { kind: "no_input" };
  if ("invalid" in input) return { kind: "protocol_mismatch", detail: input.invalid };
  const owner = ownerState(paths);
  if (owner.kind !== "absent" && owner.owner.protocol !== DRIVER_PROTOCOL) return { kind: "protocol_mismatch", detail: `owner speaks protocol ${owner.owner.protocol}` };
  if (owner.kind === "alive") return { kind: "running", pid: owner.owner.pid };
  if (owner.kind === "dead") return endsWithTerminal(paths.log) ? { kind: "finished" } : { kind: "lost" };

  const err = openSync(paths.err, "a", 0o644);
  const child = spawn(process.execPath, [driverPath, "run", paths.dir.slice(paths.dir.lastIndexOf("/") + 1)], { detached: true, stdio: ["ignore", err, err] });
  closeSync(err);
  child.unref();
  const until = Date.now() + START_WAIT_MS;
  while (Date.now() < until) {
    const now = ownerState(paths);
    if (now.kind !== "absent") return now.owner.pid === child.pid ? { kind: "started", pid: now.owner.pid } : { kind: "running", pid: now.owner.pid };
    await sleep(50);
  }
  return { kind: "start_failed", detail: tailOf(paths.err) };
}

const tailOf = (path: string) => (existsSync(path) ? readFileSync(path, "utf8").slice(-2_000) : "");

async function run(paths: TurnPaths): Promise<void> {
  if (claimTurn(paths, selfOwner(new Date())) === "taken") return;
  const input = readInput(paths);
  if (input === "missing" || "invalid" in input) throw new Error(`input.json is ${input === "missing" ? "missing" : "invalid"} after the claim`);
  const profile = harnessProfile();
  const workspace = process.env.FACTORY_WORKSPACE_ROOT;
  await runDriver({
    paths,
    input: workspace ? { ...input, cwd: input.cwd.replace(/^\/workspace/, workspace) } : input,
    log: LogWriter.open(paths.log),
    profile,
    reportMcp: `${dirname(driverPath)}/report-mcp.mjs`,
    user: profile.user === null ? null : lookupUser(profile.user),
    record: process.env.FACTORY_ACP_RECORD === "1",
  });
}

/** Tests and the local sandbox swap the agent, drop the user switch and move /workspace (FACTORY_WORKSPACE_ROOT); production sets none of these. */
function harnessProfile(): HarnessProfile {
  const command = process.env.FACTORY_AGENT_COMMAND;
  const user = process.env.FACTORY_AGENT_USER;
  return {
    ...CLAUDE,
    ...(command ? { command: JSON.parse(command) as string[] } : {}),
    ...(user === undefined ? {} : { user: user === "" ? null : user }),
  };
}

function lookupUser(name: string): AgentUser {
  const line = readFileSync("/etc/passwd", "utf8")
    .split("\n")
    .find((entry) => entry.startsWith(`${name}:`));
  const [, , uid, gid, , home] = line?.split(":") ?? [];
  if (!uid || !gid || !home) throw new Error(`user ${name} is not in /etc/passwd`);
  return { name, uid: Number(uid), gid: Number(gid), home };
}

async function reap(paths: TurnPaths): Promise<ReapResult> {
  const agent = existsSync(paths.agentPid) ? AgentPid.parse(JSON.parse(readFileSync(paths.agentPid, "utf8"))) : null;
  const owner = ownerState(paths);
  const [a, d] = await Promise.all([stopGroup(agent?.pgid ?? null), stopGroup(owner.kind === "alive" ? owner.owner.pid : null)]);
  return { agent: a, driver: d, strays: agent?.uid ? killProcessesOf(agent.uid) : 0 };
}

/** SIGKILLs every process whose real uid is `uid`, by /proc. The agent user runs nothing but this sandbox's one turn. */
function killProcessesOf(uid: number): number {
  if (process.platform !== "linux") return 0;
  let killed = 0;
  for (const pid of readdirSync("/proc").filter((name) => /^\d+$/.test(name))) {
    let status: string;
    try {
      status = readFileSync(`/proc/${pid}/status`, "latin1");
    } catch {
      continue;
    }
    if (Number(/^Uid:\s+(\d+)/m.exec(status)?.[1]) !== uid) continue;
    try {
      process.kill(Number(pid), "SIGKILL");
      killed++;
    } catch {
      // It exited between the scan and the kill.
    }
  }
  return killed;
}

const groupExists = (pgid: number) => {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

async function stopGroup(pgid: number | null): Promise<ReapResult["agent"]> {
  if (pgid === null || !groupExists(pgid)) return "absent";
  process.kill(-pgid, "SIGTERM");
  const until = Date.now() + 5_000;
  while (Date.now() < until) {
    if (!groupExists(pgid)) return "terminated";
    await sleep(100);
  }
  process.kill(-pgid, "SIGKILL");
  return "killed";
}

async function print(lines: string): Promise<void> {
  if (!process.stdout.write(lines)) await new Promise((resolve) => process.stdout.once("drain", resolve));
}

async function main(): Promise<void> {
  const paths = turnPaths(root, TurnId.parse(turnArg));
  switch (command) {
    case "start":
      return void (await print(`${JSON.stringify(await start(paths))}\n`));
    case "run":
      return run(paths);
    case "follow": {
      const end = await follow(paths, { after: flag("--after"), maxMs: flag("--max-ms") }, print);
      process.exitCode = FOLLOW_EXIT[end];
      return;
    }
    case "reap":
      return void (await print(`${JSON.stringify(await reap(paths))}\n`));
    default:
      process.stderr.write("usage: driver.mjs start|run|follow|reap <turn> [--after <seq> --max-ms <ms>]\n");
      process.exitCode = 2;
  }
}

await main();

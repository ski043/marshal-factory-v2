import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import type { AgentPid, ReapResult } from "../protocol";

export type Kill = (pid: number, signal: NodeJS.Signals | 0) => void;
type GroupOutcome = ReapResult["agent"];
type Proc = { pid: number; ppid: number; pgid: number; uid: number; threads: number };

const systemKill: Kill = (pid, signal) => process.kill(pid, signal);

function signalUnlessGone(pid: number, sig: NodeJS.Signals | 0, kill: Kill): boolean {
  try {
    kill(pid, sig);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

const groupExists = (pgid: number, kill: Kill) => {
  try {
    return signalUnlessGone(-pgid, 0, kill);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") return true;
    throw error;
  }
};

export async function stopGroup(pgid: number | null, graceMs: number, kill: Kill = systemKill): Promise<GroupOutcome> {
  if (pgid === null || !signalUnlessGone(-pgid, "SIGTERM", kill)) return "absent";
  const until = Date.now() + graceMs;
  while (Date.now() < until) {
    if (!groupExists(pgid, kill)) return "terminated";
    await sleep(50);
  }
  return signalUnlessGone(-pgid, "SIGKILL", kill) ? "killed" : "terminated";
}

/** Claude runs each Bash tool in its own process group, and a tool orphaned by the agent's exit keeps only its uid. */
function agentProcesses(agent: AgentPid, procs: readonly Proc[]): Proc[] {
  const members = new Set(procs.filter((p) => p.pgid === agent.pgid || p.uid === agent.uid).map((p) => p.pid));
  for (let grew = true; grew; ) {
    grew = false;
    for (const p of procs) {
      if (members.has(p.pid) || !members.has(p.ppid)) continue;
      members.add(p.pid);
      grew = true;
    }
  }
  return procs.filter((p) => members.has(p.pid));
}

/** SIGSTOP leaves a process alive, so its pid can't be reused, and stopped it can't fork past the next listing. */
function freeze(agent: AgentPid, frozen: Set<number>, spareGroup: boolean, kill: Kill): Set<number> {
  for (let round = 0; round < 10; round++) {
    const fresh = agentProcesses(agent, listProcesses()).filter((p) => !frozen.has(p.pid) && !(spareGroup && p.pgid === agent.pgid));
    if (fresh.length === 0) break;
    for (const p of fresh) if (signalUnlessGone(p.pid, "SIGSTOP", kill)) frozen.add(p.pid);
  }
  return frozen;
}

export function killAgentProcesses(agent: AgentPid, kill: Kill = systemKill, frozen = new Set<number>()): number {
  let killed = 0;
  for (const pid of freeze(agent, frozen, false, kill)) if (signalUnlessGone(pid, "SIGKILL", kill)) killed++;
  return killed;
}

export async function stopAgent(agent: AgentPid, graceMs: number, kill: Kill = systemKill): Promise<{ group: GroupOutcome; strays: number }> {
  const strays = freeze(agent, new Set(), true, kill);
  const group = await stopGroup(agent.pgid, graceMs, kill);
  return { group, strays: killAgentProcesses(agent, kill, strays) };
}

const MARKED_STOP_MS = 10_000;

const carries = (pid: number, marker: string) => {
  try {
    return readFileSync(`/proc/${pid}/environ`, "latin1").split("\0").includes(marker);
  } catch {
    return false;
  }
};

export async function stopMarked(marker: string, uid: number, settleMs: number, kill: Kill = systemKill): Promise<boolean> {
  const until = Date.now() + MARKED_STOP_MS;
  let quietSince = Date.now();
  while (Date.now() < until) {
    const frozen = new Set<number>();
    for (let round = 0; round < 10; round++) {
      const fresh = listProcesses().filter((p) => p.uid === uid && !frozen.has(p.pid) && carries(p.pid, marker));
      if (fresh.length === 0) break;
      for (const p of fresh) if (signalUnlessGone(p.pid, "SIGSTOP", kill)) frozen.add(p.pid);
    }
    for (const pid of frozen) signalUnlessGone(pid, "SIGKILL", kill);
    if (frozen.size > 0) quietSince = Date.now();
    else if (Date.now() - quietSince >= settleMs) return true;
    await sleep(50);
  }
  return false;
}

export const agentTasks = (agent: AgentPid) => agentProcesses(agent, listProcesses(true)).reduce((sum, p) => sum + p.threads, 0);

function listProcesses(withZombies = false): Proc[] {
  if (process.platform !== "linux") return psProcesses();
  return readdirSync("/proc").flatMap((name) => {
    if (!/^\d+$/.test(name)) return [];
    let stat: string;
    let status: string;
    try {
      stat = readFileSync(`/proc/${name}/stat`, "latin1");
      status = readFileSync(`/proc/${name}/status`, "latin1");
    } catch {
      return [];
    }
    const [state, ppid, pgid] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const uid = /^Uid:\s+(\d+)/m.exec(status)?.[1];
    if ((state === "Z" && !withZombies) || state === "X" || uid === undefined) return [];
    const threads = Number(/^Threads:\s+(\d+)/m.exec(status)?.[1] ?? 1);
    return [{ pid: Number(name), ppid: Number(ppid), pgid: Number(pgid), uid: Number(uid), threads }];
  });
}

function psProcesses(): Proc[] {
  return execFileSync("ps", ["-axo", "pid=,ppid=,pgid=,uid=,stat="], { encoding: "utf8" })
    .split("\n")
    .flatMap((line) => {
      const [pid, ppid, pgid, uid, stat] = line.trim().split(/\s+/);
      if (!stat || stat.startsWith("Z")) return [];
      return [{ pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), uid: Number(uid), threads: 1 }];
    });
}

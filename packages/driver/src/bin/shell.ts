import { spawn } from "node:child_process";
import { appendFileSync, chmodSync, chownSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import type { Server } from "node:net";
import { basename } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { ControlMessage, REPORT_SOCKET_ENV, type ReportReply, type TurnInput, type TurnPaths } from "../protocol";
import { AcpConnection } from "./acp";
import type { HarnessProfile } from "./claude";
import { type DriverInput, type DriverOutput, type DriverState, driverStep, initialDriverState, type ReportConnectionId } from "./core";
import type { LogWriter } from "./log";
import { serveReports } from "./report-socket";

export interface AgentUser {
  uid: number;
  gid: number;
  home: string;
  name: string;
}

export interface DriverRun {
  paths: TurnPaths;
  input: TurnInput;
  log: LogWriter;
  profile: HarnessProfile;
  reportMcp: string;
  user: AgentUser | null;
  /** Records every ACP frame and report request to paths.acp, for the reducer's fixtures. */
  record: boolean;
}

const TICK_MS = 250;
const CONTROL_POLL_MS = 500;
const CONTROL_PARSE_GRACE_MS = 5_000;
const TERM_GRACE_MS = 2_000;

/** Wires the agent process, its ACP stdio, the report socket and the control directory to driverStep, and performs its outputs. */
export async function runDriver(run: DriverRun): Promise<void> {
  const { paths, input, log, profile, user } = run;
  const t0 = Date.now();
  const record = (dir: "in" | "out" | "report", frame: unknown) => {
    if (run.record) appendFileSync(paths.acp, `${JSON.stringify({ dir, t: Date.now() - t0, frame })}\n`, { mode: 0o600 });
  };

  let state: DriverState = initialDriverState;
  let done!: () => void;
  const finished = new Promise<void>((resolve) => (done = resolve));
  const replies = new Map<ReportConnectionId, (r: ReportReply) => void>();
  let nextReply = 0;

  process.chdir(paths.dir);
  const server: Server = await serveReports(basename(paths.socket), (request, reply) => {
    const replyTo = nextReply++;
    replies.set(replyTo, reply);
    record("report", request);
    dispatch({ kind: "report", request, replyTo });
  });
  chmodSync(paths.socket, user ? 0o660 : 0o600);
  if (user) chownSync(paths.socket, 0, user.gid);

  const agent = spawn(profile.command[0] as string, profile.command.slice(1), {
    cwd: input.cwd,
    env: agentEnv(profile, input, user),
    detached: true,
    stdio: ["pipe", "pipe", "inherit"],
    ...(user ? { uid: user.uid, gid: user.gid } : {}),
  });
  const agentGroup = agent.pid;
  if (agentGroup !== undefined) writeFileSync(paths.agentPid, JSON.stringify({ pgid: agentGroup, uid: user?.uid ?? null }), { mode: 0o644 });
  agent.on("error", (error) => {
    process.stderr.write(`agent spawn failed: ${error.message}\n`);
    dispatch({ kind: "agent.exit", code: null, signal: null });
  });
  agent.on("exit", (code, signal) => dispatch({ kind: "agent.exit", code, signal }));

  const acp = new AcpConnection(
    agent.stdin,
    agent.stdout,
    (message) => {
      switch (message.kind) {
        case "response":
          return dispatch({ kind: "acp.response", request: message.id, result: message.result });
        case "error":
          return dispatch({ kind: "acp.error", request: message.id, message: message.message });
        case "update":
          return dispatch({ kind: "acp.update", update: message.update, now: Date.now() });
        case "permission":
          return dispatch({ kind: "acp.permission", request: message.id, toolCall: message.toolCall, options: message.options });
      }
    },
    record,
  );
  agent.stdin.on("error", () => {});

  const killAgent = async () => {
    if (agentGroup === undefined || agent.exitCode !== null || agent.signalCode !== null) return;
    signalGroup(agentGroup, "SIGTERM");
    const until = Date.now() + TERM_GRACE_MS;
    while (Date.now() < until && agent.exitCode === null && agent.signalCode === null) await sleep(50);
    signalGroup(agentGroup, "SIGKILL");
  };

  let exiting = false;
  function perform(output: DriverOutput) {
    switch (output.kind) {
      case "emit": {
        const seq = log.event(output.event, new Date());
        if (output.replyTo !== undefined) {
          replies.get(output.replyTo)?.({ ok: true, seq });
          replies.delete(output.replyTo);
        }
        return;
      }
      case "reportError":
        replies.get(output.replyTo)?.({ ok: false, error: output.error });
        replies.delete(output.replyTo);
        return;
      case "acp.request":
        return acp.request(output.request, output.method, output.params);
      case "acp.notify":
        return acp.notify(output.method, output.params);
      case "acp.permissionReply":
        return acp.respond(output.request, { outcome: output.optionId === null ? { outcome: "cancelled" } : { outcome: "selected", optionId: output.optionId } });
      case "killAgent":
        void killAgent();
        return;
      case "exit":
        exiting = true;
        return;
    }
  }

  function dispatch(next: DriverInput) {
    if (exiting) {
      if (next.kind === "report") replies.get(next.replyTo)?.({ ok: false, error: "The turn has ended." });
      return;
    }
    const step = driverStep(state, next);
    state = step.state;
    for (const output of step.out) perform(output);
    if (exiting) done();
  }

  const ticker = setInterval(() => dispatch({ kind: "tick", now: Date.now() }), TICK_MS);
  const controls = new ControlInbox(paths.control);
  const poller = setInterval(() => {
    for (const message of controls.poll(Date.now(), (name, error) => dispatch({ kind: "control.rejected", name, error }))) dispatch({ kind: "control", message, now: Date.now() });
  }, CONTROL_POLL_MS);

  dispatch({ kind: "boot", input, profile, mcp: { name: "factory", command: "node", args: [run.reportMcp], env: [{ name: REPORT_SOCKET_ENV, value: paths.socket }] }, now: Date.now() });

  await finished;
  clearInterval(ticker);
  clearInterval(poller);
  server.close();
  for (const reply of replies.values()) reply({ ok: false, error: "The turn has ended." });
  await killAgent();
  log.close();
}

function agentEnv(profile: HarnessProfile, input: TurnInput, user: AgentUser | null): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: user?.home ?? process.env.HOME ?? "/root",
    LANG: process.env.LANG ?? "C.UTF-8",
    ...profile.env,
  };
  if (user) Object.assign(env, { USER: user.name, LOGNAME: user.name, SHELL: "/bin/bash" });
  if (process.env.ANTHROPIC_API_KEY) env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
  if (input.model) env.ANTHROPIC_MODEL = input.model;
  return env;
}

function signalGroup(pgid: number, signal: NodeJS.Signals) {
  try {
    process.kill(-pgid, signal);
  } catch {
    // ESRCH: the group is already gone.
  }
}

/** Uploaded control files, applied once each in name order. A file that doesn't parse yet is retried until the grace runs out, then dropped. */
class ControlInbox {
  private readonly seen = new Set<string>();
  private readonly firstSeen = new Map<string, number>();

  constructor(private readonly dir: string) {}

  poll(now: number, onDrop: (id: string, error: string) => void): ControlMessage[] {
    let names: string[];
    try {
      names = readdirSync(this.dir).filter((name) => name.endsWith(".json")).sort();
    } catch {
      return [];
    }
    const ready: ControlMessage[] = [];
    for (const name of names) {
      if (this.seen.has(name)) continue;
      const parsed = readControl(`${this.dir}/${name}`);
      if (parsed?.success) {
        this.seen.add(name);
        ready.push(parsed.data);
        continue;
      }
      const first = this.firstSeen.get(name) ?? now;
      this.firstSeen.set(name, first);
      if (now - first >= CONTROL_PARSE_GRACE_MS) {
        this.seen.add(name);
        onDrop(name, parsed ? "invalid control message" : "unreadable control file");
      }
    }
    return ready;
  }
}

function readControl(path: string) {
  try {
    return ControlMessage.safeParse(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return null;
  }
}

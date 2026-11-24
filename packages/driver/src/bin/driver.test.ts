import { parseLine } from "@factory/events";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { basename, dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { AgentPid, REPORT_SOCKET_ENV, type ReportReply, StartResult, type TurnPaths } from "../protocol";
import { alive, CLAIMER, type DriverRoot, driverRoot, LEAKY_AGENT, runDriverCommand, STUBBORN_AGENT } from "./fixtures/root";
import { LogWriter } from "./log";

let root: DriverRoot;
beforeAll(async () => {
  root = await driverRoot();
});
afterAll(() => root.dispose());

const blockingAgent = (marker: string) => ({
  FACTORY_AGENT_COMMAND: JSON.stringify(["bash", "-c", `echo $$ >> '${marker}'; exec cat > /dev/null`]),
  FACTORY_AGENT_USER: "",
  FACTORY_WORKSPACE_ROOT: root.workspace,
});

async function waitFor(predicate: () => boolean, ms = 10_000) {
  const end = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > end) throw new Error("timed out");
    await sleep(20);
  }
}

function ask(socket: string, line: string): Promise<ReportReply> {
  return new Promise((resolve, reject) => {
    let out = "";
    const previous = process.cwd();
    process.chdir(dirname(socket));
    const connection = createConnection({ path: basename(socket) }, () => connection.write(line));
    process.chdir(previous);
    connection.setEncoding("utf8");
    connection.on("data", (d: string) => (out += d));
    connection.on("error", reject);
    connection.on("close", () => resolve(JSON.parse(out) as ReportReply));
  });
}

const logLines = (paths: TurnPaths) =>
  readFileSync(paths.log, "latin1")
    .split("\n")
    .filter(Boolean)
    .map((l) => parseLine(l));

describe("the claim", () => {
  test("20 concurrent claimants: exactly one claims the turn", async () => {
    const { turn } = root.turn();
    const results = await Promise.all(
      Array.from({ length: 20 }, async () => {
        const child = Bun.spawn(["bun", CLAIMER, root.root, turn], { stdout: "pipe" });
        return new Response(child.stdout).text();
      }),
    );
    expect(results.filter((r) => r === "claimed")).toHaveLength(1);
    expect(results.filter((r) => r === "taken")).toHaveLength(19);
  });

  test("two concurrent starts spawn one driver and one agent; a third reports running; reap stops both", async () => {
    const { turn, paths } = root.turn(true);
    const marker = `${paths.dir}/spawned`;
    const env = blockingAgent(marker);
    const starts = await Promise.all([runDriverCommand(root, ["start", turn], env), runDriverCommand(root, ["start", turn], env)]);
    const results = starts.map((s) => StartResult.parse(JSON.parse(s.stdout)));
    expect(results.map((r) => r.kind).sort()).toEqual(["running", "started"]);
    await waitFor(() => Bun.file(marker).size > 0);
    await sleep(300);
    expect(readFileSync(marker, "utf8").trim().split("\n")).toHaveLength(1);
    expect(StartResult.parse(JSON.parse((await runDriverCommand(root, ["start", turn], env)).stdout)).kind).toBe("running");

    const reaped = JSON.parse((await runDriverCommand(root, ["reap", turn])).stdout);
    expect(reaped).toEqual({ agent: "terminated", driver: "terminated", strays: 0 });
    expect(StartResult.parse(JSON.parse((await runDriverCommand(root, ["start", turn], env)).stdout)).kind).toBe("lost");
    expect(readFileSync(marker, "utf8").trim().split("\n")).toHaveLength(1);
  });

  test("start without input.json reports no_input and spawns nothing", async () => {
    const { turn, paths } = root.turn();
    expect(JSON.parse((await runDriverCommand(root, ["start", turn])).stdout)).toEqual({ kind: "no_input" });
    expect(await Bun.file(paths.owner).exists()).toBe(false);
  });
});

describe("stop", () => {
  test("a stop past the cancel deadline kills the agent and its tool in its own process group before the turn ends stopped", async () => {
    const { turn, paths } = root.turn(true);
    const toolPidFile = `${paths.dir}/tool.pid`;
    const env = {
      FACTORY_AGENT_COMMAND: JSON.stringify(["bun", STUBBORN_AGENT, toolPidFile]),
      FACTORY_AGENT_USER: "",
      FACTORY_WORKSPACE_ROOT: root.workspace,
      FACTORY_CANCEL_GRACE_MS: "300",
    };
    expect(StartResult.parse(JSON.parse((await runDriverCommand(root, ["start", turn], env)).stdout)).kind).toBe("started");
    await waitFor(() => existsSync(toolPidFile) && Bun.file(toolPidFile).size > 0);
    const tool = Number(readFileSync(toolPidFile, "utf8"));
    const agent = AgentPid.parse(JSON.parse(readFileSync(paths.agentPid, "utf8")));
    expect(alive(tool)).toBe(true);
    expect(tool).not.toBe(agent.pgid);

    writeFileSync(`${paths.control}/0001.json`, JSON.stringify({ type: "stop", control_id: "deadline", reason: "deadline" }));
    await waitFor(() => logLines(paths).some((l) => l.kind === "event" && l.event.type === "driver.finished"));
    expect(logLines(paths).at(-1)).toMatchObject({ event: { type: "driver.finished", payload: { stop: "stopped", stopped_by: "deadline", error: "the agent did not stop within 0.3 s of session/cancel" } } });
    await waitFor(() => !alive(tool) && !alive(agent.pgid), 1_000);
  });

  test("the driver exits promptly after a stop while a report connection sits open and silent", async () => {
    const { turn, paths } = root.turn(true);
    const started = StartResult.parse(JSON.parse((await runDriverCommand(root, ["start", turn], blockingAgent(`${paths.dir}/spawned`))).stdout));
    if (started.kind !== "started") throw new Error(`start: ${started.kind}`);
    await waitFor(() => existsSync(paths.socket));
    const previous = process.cwd();
    process.chdir(dirname(paths.socket));
    const silent = createConnection({ path: basename(paths.socket) });
    process.chdir(previous);
    silent.on("error", () => {});
    const closed = new Promise((resolve) => silent.once("close", resolve));
    await new Promise((resolve) => silent.once("connect", resolve));

    writeFileSync(`${paths.control}/0001.json`, JSON.stringify({ type: "stop", control_id: "job-stop-1", reason: "job_stopped" }));
    await waitFor(() => !alive(started.pid), 2_000);
    await closed;
  });
});

describe("the end of a turn", () => {
  async function startLeaky(mode: "crash" | "exit_on_cancel" | "end_turn") {
    const { turn, paths } = root.turn(true);
    const pidFile = `${paths.dir}/tool.pids`;
    const env = { FACTORY_AGENT_COMMAND: JSON.stringify(["bun", LEAKY_AGENT, mode, pidFile]), FACTORY_AGENT_USER: "", FACTORY_WORKSPACE_ROOT: root.workspace };
    const started = StartResult.parse(JSON.parse((await runDriverCommand(root, ["start", turn], env)).stdout));
    if (started.kind !== "started") throw new Error(`start: ${started.kind}`);
    await waitFor(() => existsSync(pidFile) && Bun.file(pidFile).size > 0);
    const { runner, tool } = JSON.parse(readFileSync(pidFile, "utf8")) as { runner: number; tool: number };
    const groupOf = (pid: number) => Number(Bun.spawnSync(["ps", "-o", "pgid=", "-p", String(pid)], { stdout: "pipe" }).stdout.toString().trim());
    expect(groupOf(tool)).toBe(tool);
    expect(groupOf(runner)).toBe(AgentPid.parse(JSON.parse(readFileSync(paths.agentPid, "utf8"))).pgid);
    return { paths, driver: started.pid, runner, tool };
  }

  async function aliveWithDriverFrozenAtTerminalLine(paths: TurnPaths, driver: number, pids: number[]) {
    const end = Date.now() + 15_000;
    while (!(existsSync(paths.log) && readFileSync(paths.log, "latin1").includes('"driver.finished"'))) {
      if (Date.now() > end) throw new Error("no driver.finished");
      await sleep(1);
    }
    process.kill(driver, "SIGSTOP");
    try {
      return pids.map(alive);
    } finally {
      process.kill(driver, "SIGCONT");
    }
  }

  test("an agent that crashes while its tool runs in its own process group: the tool is gone before driver.finished is written", async () => {
    const { paths, driver, runner, tool } = await startLeaky("crash");
    expect(await aliveWithDriverFrozenAtTerminalLine(paths, driver, [runner, tool])).toEqual([false, false]);
    expect(logLines(paths).at(-1)).toMatchObject({ event: { type: "driver.finished", payload: { stop: "agent_exited", error: "agent exited (code 3)" } } });
    await waitFor(() => !alive(driver), 2_000);
  });

  test("an agent that exits during cancelling: its tool is gone before driver.finished stopped is written", async () => {
    const { paths, driver, runner, tool } = await startLeaky("exit_on_cancel");
    writeFileSync(`${paths.control}/0001.json`, JSON.stringify({ type: "stop", control_id: "job-stop-1", reason: "job_stopped" }));
    expect(await aliveWithDriverFrozenAtTerminalLine(paths, driver, [runner, tool])).toEqual([false, false]);
    expect(logLines(paths).at(-1)).toMatchObject({ event: { type: "driver.finished", payload: { stop: "stopped", stopped_by: "job-stop-1", error: null } } });
    await waitFor(() => !alive(driver), 2_000);
  });

  test("a turn that ends end_turn with a background process left: it is gone before driver.finished is written", async () => {
    const { paths, driver, runner, tool } = await startLeaky("end_turn");
    expect(await aliveWithDriverFrozenAtTerminalLine(paths, driver, [runner, tool])).toEqual([false, false]);
    expect(logLines(paths).at(-1)).toMatchObject({ event: { type: "driver.finished", payload: { stop: "end_turn" } } });
    await waitFor(() => !alive(driver), 2_000);
  });
});

describe("LogWriter", () => {
  test("numbers 10 000 lines 1..10 000 with no gap, and refuses to reopen a log that has lines", () => {
    const { paths } = root.turn();
    const log = LogWriter.open(paths.log);
    for (let i = 0; i < 10_000; i++) log.event({ type: "driver.notice", payload: { level: "info", code: "n", message: `${i}` } }, new Date());
    log.close();
    expect(logLines(paths).map((l) => l.seq)).toEqual(Array.from({ length: 10_000 }, (_, i) => i + 1));
    expect(() => LogWriter.open(paths.log)).toThrow(/one writer, ever/);
  });

  test("an event that breaks its spec still takes its seq, as a bad_event notice", () => {
    const { paths } = root.turn();
    const log = LogWriter.open(paths.log);
    const seq = log.event({ type: "agent.plan", payload: { entries: Array.from({ length: 5000 }, () => ({ content: "x", status: "pending" as const })) } }, new Date());
    log.close();
    expect(seq).toBe(1);
    expect(logLines(paths)).toMatchObject([{ kind: "event", seq: 1, event: { type: "driver.notice", payload: { code: "bad_event" } } }]);
  });
});

describe("the report socket and report-mcp", () => {
  let turnPaths: TurnPaths;
  let turn: string;

  beforeAll(async () => {
    ({ turn, paths: turnPaths } = root.turn(true));
    const started = StartResult.parse(JSON.parse((await runDriverCommand(root, ["start", turn], blockingAgent(`${root.root}/report-agent`))).stdout));
    expect(started.kind).toBe("started");
    await waitFor(() => existsSync(turnPaths.socket));
  });
  afterAll(async () => {
    await runDriverCommand(root, ["reap", turn]);
  });

  test("an invalid report_stage is refused and writes no line; a valid one is answered with the seq of its line", async () => {
    const before = logLines(turnPaths).length;
    const bad = await ask(turnPaths.socket, `${JSON.stringify({ tool: "report_stage", args: { stage: "waiting", summary: "stuck" } })}\n`);
    expect(bad.ok).toBe(false);
    expect(logLines(turnPaths)).toHaveLength(before);

    const good = await ask(turnPaths.socket, `${JSON.stringify({ tool: "report_stage", args: { stage: "implementing", summary: "on it" } })}\n`);
    expect(good).toEqual({ ok: true, seq: before + 1 });
    expect(logLines(turnPaths).at(-1)).toEqual({ kind: "event", seq: before + 1, event: { type: "stage.reported", payload: { stage: "implementing", summary: "on it" } } });
  });

  async function mcp(socket: string, frames: object[]): Promise<Record<string, unknown>[]> {
    const child = Bun.spawn(["node", root.bundle.reportMcp], { env: { ...process.env, [REPORT_SOCKET_ENV]: socket }, stdin: "pipe", stdout: "pipe" });
    for (const frame of frames) child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
    await child.stdin.flush();
    const replies: Record<string, unknown>[] = [];
    const reader = child.stdout.getReader();
    const decoder = new TextDecoder();
    let buffered = "";
    while (replies.length < frames.filter((f) => "id" in f).length) {
      const { value, done } = await reader.read();
      if (done) break;
      buffered += decoder.decode(value, { stream: true });
      const lines = buffered.split("\n");
      buffered = lines.pop() ?? "";
      replies.push(...lines.filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>));
    }
    child.kill();
    return replies.sort((a, b) => Number(a.id) - Number(b.id));
  }

  test("report-mcp lists both tools with flat object schemas and turns a call into 'Recorded as event N.'", async () => {
    const [init, list, call, invalid] = await mcp(turnPaths.socket, [
      { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } },
      { method: "notifications/initialized" },
      { id: 2, method: "tools/list", params: {} },
      { id: 3, method: "tools/call", params: { name: "request_pr", arguments: { title: "Add hello", body: "b" } } },
      { id: 4, method: "tools/call", params: { name: "report_stage", arguments: { stage: "nonsense", summary: "x" } } },
    ]);
    expect(init).toMatchObject({ id: 1, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } });
    const tools = (list?.result as { tools: { name: string; inputSchema: { type: string } }[] }).tools;
    expect(tools.map((t) => [t.name, t.inputSchema.type])).toEqual([
      ["report_stage", "object"],
      ["request_pr", "object"],
    ]);
    const text = (r: Record<string, unknown> | undefined) => (r?.result as { content: { text: string }[] }).content[0]?.text;
    const seq = logLines(turnPaths).at(-1)?.seq;
    expect(text(call)).toBe(`Recorded as event ${seq}.`);
    expect(logLines(turnPaths).at(-1)).toMatchObject({ event: { type: "pr.requested", payload: { title: "Add hello", body: "b" } } });
    expect(invalid?.result).toMatchObject({ isError: true });
    expect(text(invalid)).toMatch(/^Invalid arguments/);
  });

  test("report-mcp with no driver listening tells the agent to end its turn", async () => {
    const gone = `${root.root}/nobody.sock`;
    rmSync(gone, { force: true });
    const [, call] = await mcp(gone, [
      { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
      { id: 2, method: "tools/call", params: { name: "report_stage", arguments: { stage: "implementing", summary: "x" } } },
    ]);
    expect(call?.result).toEqual({ content: [{ type: "text", text: "The factory is not listening. End your turn." }], isError: true });
  });
});

import { SandboxGroupId, type SandboxId, SnapshotId, TurnId, turnCost, turnPrompt } from "@factory/core";
import { type AgentEvent, parseLine } from "@factory/events";
import { renderSandboxApi, resolveWorkspaceId, SandboxClient } from "@factory/sandbox";
import { mkdirSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { type DriverHost, driverHost, type FollowEnd, loadDriverBundle } from "../src/host";
import { FACTORY_ROOT, shellQuote as q, turnPaths } from "../src/protocol";
import { buildDriver } from "./build";
import { fileURLToPath } from "node:url";

const { values: args } = parseArgs({
  options: {
    snapshot: { type: "string" },
    group: { type: "string" },
    record: { type: "boolean", default: false },
    model: { type: "string", default: "haiku" },
  },
});
const renderKey = process.env.RENDER_API_KEY;
const llmUrl = process.env.FACTORY_LLM_URL;
const llmToken = process.env.FACTORY_LLM_TOKEN;
if (!renderKey || !llmUrl || !llmToken || !args.snapshot || !args.group) {
  throw new Error(
    "usage: RENDER_API_KEY=… FACTORY_LLM_URL=https://…/api/llm FACTORY_LLM_TOKEN=sft1.… bun live-turn.ts --snapshot snp-… --group sbg-… [--record] [--model haiku]\n" +
      "The sandbox reaches the model only through a factory proxy; the token must be one that proxy admits.",
  );
}
const llm = { base_url: llmUrl, token: llmToken };

const t0 = Date.now();
const clock = () => `${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s`;
const log = (msg: string, fields: Record<string, unknown> = {}) => console.log(clock(), msg, Object.keys(fields).length ? JSON.stringify(fields) : "");
const failures: string[] = [];
const check = (ok: boolean, what: string, detail: unknown = "") => {
  log(`${ok ? "PASS" : "FAIL"} ${what}`, detail === "" ? {} : { detail });
  if (!ok) failures.push(what);
};

const FIXTURES = fileURLToPath(new URL("../../testing/fixtures/acp/", import.meta.url));
const WORKSPACE = "/workspace/demo";

const sandboxes = new SandboxClient(renderSandboxApi(renderKey, await resolveWorkspaceId(renderKey, process.env.RENDER_WORKSPACE_ID)));
await buildDriver();
const bundle = loadDriverBundle();
log("bundle", { sha12: bundle.sha12, driverBytes: bundle.driver.length, reportMcpBytes: bundle.reportMcp.length });

type Collected = { raw: string; seq: number; event: AgentEvent };

async function followAll(host: DriverHost, turn: TurnId, collected: Collected[], hook?: (line: Collected, abort: () => void) => void): Promise<{ ends: FollowEnd[] }> {
  const ends: FollowEnd[] = [];
  for (;;) {
    const controller = new AbortController() as unknown as { abort(): void; signal: AbortSignal };
    const after = collected.at(-1)?.seq ?? 0;
    const end = await host.follow(
      turn,
      after,
      (raw) => {
        const parsed = parseLine(raw);
        if (parsed.kind !== "event") throw new Error(`line ${parsed.seq} rejected: ${parsed.detail}`);
        const line = { raw, seq: parsed.seq, event: parsed.event };
        collected.push(line);
        hook?.(line, () => controller.abort());
      },
      { maxMs: 120_000, signal: controller.signal },
    );
    ends.push(end);
    log(`follow segment after ${after} ended ${end.kind}`, { lines: collected.length, lastSeq: collected.at(-1)?.seq ?? 0 });
    if (end.kind === "finished" || end.kind === "lost" || end.kind === "not_started" || end.kind === "protocol_mismatch" || end.kind === "gone") return { ends };
  }
}

const dense = (lines: Collected[]) => lines.every((line, i) => line.seq === i + 1);
const countTypes = (lines: Collected[]) => lines.reduce<Record<string, number>>((acc, l) => ({ ...acc, [l.event.type]: (acc[l.event.type] ?? 0) + 1 }), {});

let sandboxId: SandboxId | null = null;
let createdAt = 0;
try {
  const created = await sandboxes.create({
    name: `fx-live-turn-${Date.now().toString(36)}`,
    groupId: SandboxGroupId.parse(args.group),
    source: { kind: "snapshot", snapshotId: SnapshotId.parse(args.snapshot) },
    networkPolicy: { type: "allow-list", hosts: [new URL(llmUrl).hostname] },
    idleTimeoutSeconds: 300,
    timeoutSeconds: 3_600,
  });
  sandboxId = created.id;
  createdAt = Date.now();
  log("created", { sandboxId, status: created.status });
  const running = await sandboxes.waitUntilRunning(created.id);
  log("running", { policy: running.networkPolicy });
  const id = created.id;
  const sh = (command: string) => sandboxes.execOrThrow(id, command);

  await sh(
    [
      `install -d -o runner -g runner ${WORKSPACE}`,
      `cd ${WORKSPACE}`,
      "runuser -u runner -- git init -q -b main",
      "runuser -u runner -- git -c user.name=factory -c user.email=factory@localhost commit -q --allow-empty -m 'factory scratch'",
    ].join(" && "),
  );
  log("scratch workspace", { head: (await sh(`cd ${WORKSPACE} && runuser -u runner -- git rev-parse HEAD`)).trim() });

  const host = driverHost(sandboxes, id, { bundle, record: args.record });
  await host.install();
  const installedAt = Date.now();
  await host.install();
  log("installed twice", { secondInstallMs: Date.now() - installedAt });

  const turn = TurnId.parse(`turn_live_${Date.now().toString(36)}`);
  const task = "Create a file hello.txt containing the single line hi. Report the stage implementing, then call request_pr with a short title and body.";
  await host.putInput(turn, { turn_id: turn, input_id: turn, prompt: turnPrompt("start", task), resume: null, cwd: WORKSPACE, model: args.model ?? null, llm });
  const startedAt = Date.now();
  const starts = await Promise.all([host.start(turn), host.start(turn)]);
  log("two concurrent starts", { starts, ms: Date.now() - startedAt });
  check(starts.filter((s) => s.kind === "started").length === 1 && starts.filter((s) => s.kind === "running").length === 1, "exactly one start spawned the driver", starts);
  const pids = new Set(starts.flatMap((s) => ("pid" in s ? [s.pid] : [])));
  check(pids.size === 1, "both starts name the same driver pid", [...pids]);
  const drivers = (await sh(`ps -eo args | grep -c '[d]river.mjs run ${turn}' || true`)).trim();
  check(drivers === "1", "one driver process runs the turn", drivers);

  const lines: Collected[] = [];
  let firstLineMs: number | null = null;
  const { ends } = await followAll(host, turn, lines, (line, abort) => {
    firstLineMs ??= Date.now() - startedAt;
    if (line.seq === 3 && !lines.slice(0, -1).some((l) => l.seq === 3)) abort();
  });
  const finishedAt = Date.now();
  check(ends[0]?.kind === "dropped", "the aborted follow surfaced as dropped", ends[0]?.kind);
  check(dense(lines), "turn 1 lines are seq 1..N, dense, once each", { n: lines.length, seqs: lines.map((l) => l.seq).join(",") });
  const types = countTypes(lines);
  log("turn 1 event counts", types);
  for (const type of ["session.ready", "prompt.sent", "agent.message", "tool.started", "tool.finished", "stage.reported", "pr.requested", "agent.usage", "driver.finished"]) {
    check((types[type] ?? 0) > 0, `turn 1 has ${type}`);
  }
  check(lines.some((l) => l.event.type === "stage.reported" && l.event.payload.stage === "implementing"), "stage.reported implementing");
  const toolTitles = lines.flatMap((l) => (l.event.type === "tool.started" ? [l.event.payload.title] : []));
  log("tool titles", { toolTitles });
  const last = lines.at(-1)?.event;
  check(last?.type === "driver.finished" && last.payload.stop === "end_turn", "the last line is driver.finished end_turn", last);
  const costs = lines.flatMap((l) => (l.event.type === "agent.usage" ? [l.event.payload.session_cost_usd] : []));
  check(costs.length > 0 && (costs.at(-1) ?? 0) > 0, "agent.usage reports a cost above 0", costs);
  log("turn 1 cost", { sessionCumulative: costs.at(-1), turnDelta: turnCost(null, costs.at(-1) ?? null) });
  log("turn 1 timings", { firstLineMs, turnMs: finishedAt - startedAt });

  const third = await host.start(turn);
  check(third.kind === "finished", "a third start after the end reports finished", third);
  const t = turnPaths(FACTORY_ROOT, turn);
  const owners = (await sh(`stat -c '%U %a %n' ${q(`${WORKSPACE}/hello.txt`)} ${q(t.log)} ${q(t.dir)}`)).trim();
  log("ownership", { owners });
  check(/^runner /.test(owners), "hello.txt exists and is owned by runner", owners);
  check(/root 644 .*events\.jsonl/.test(owners), "events.jsonl is root:644");
  const runnerWrites = await sandboxes.exec(id, `runuser -u runner -- test -w ${q(t.log)}`);
  check(runnerWrites.exitCode !== 0, "runner cannot write events.jsonl", runnerWrites.exitCode);
  log("hello.txt", { content: (await sh(`cat ${q(`${WORKSPACE}/hello.txt`)}`)).trim() });

  if (args.record) {
    mkdirSync(FIXTURES, { recursive: true });
    const acp = new TextDecoder().decode(await sandboxes.readFile(id, t.acp));
    const events = new TextDecoder().decode(await sandboxes.readFile(id, t.log));
    writeFileSync(`${FIXTURES}claude-0.110.1-turn.acp.jsonl`, acp);
    writeFileSync(`${FIXTURES}claude-0.110.1-turn.events.jsonl`, events);
    log("recorded fixtures", { acpFrames: acp.split("\n").filter(Boolean).length, events: events.split("\n").filter(Boolean).length });
  }

  const turn2 = TurnId.parse(`turn_kill_${Date.now().toString(36)}`);
  const longTask = "First run this shell command and wait for it to finish: for i in $(seq 1 60); do echo tick $i; sleep 2; done. Then write an essay of about 1500 words on the history of version control into essay.md.";
  await host.putInput(turn2, { turn_id: turn2, input_id: turn2, prompt: turnPrompt("start", longTask), resume: null, cwd: WORKSPACE, model: args.model ?? null, llm });
  const start2 = await host.start(turn2);
  check(start2.kind === "started", "turn 2 started", start2);
  const pid2 = "pid" in start2 ? start2.pid : 0;
  const lines2: Collected[] = [];
  const midTurn = new AbortController() as unknown as { abort(): void; signal: AbortSignal };
  const first = await host.follow(
    turn2,
    0,
    (raw) => {
      const parsed = parseLine(raw);
      if (parsed.kind !== "event") throw new Error(`line ${parsed.seq} rejected`);
      lines2.push({ raw, seq: parsed.seq, event: parsed.event });
      if (parsed.event.type === "tool.started" && parsed.event.payload.kind === "execute") midTurn.abort();
    },
    { maxMs: 120_000, signal: midTurn.signal },
  );
  log("turn 2 first segment", { end: first.kind, lines: lines2.length, types: countTypes(lines2) });
  const runnerPs = `ps -o pid,pgid,stat,user,args -u runner --no-headers || true`;
  const t2 = turnPaths(FACTORY_ROOT, turn2);
  // Freeze the agent first, so it can't exit on its own when the driver's pipe closes: reap must do the cleanup.
  const freezeAndKill = `${runnerPs}; pg=$(sed 's/.*"pgid":\\([0-9]*\\).*/\\1/' ${q(t2.agentPid)}) && kill -STOP -"$pg" && kill -9 ${pid2}`;
  const killed = await sandboxes.exec(id, freezeAndKill);
  log("runner processes before kill", { ps: killed.stdout.trim() });
  if (killed.exitCode !== 0) {
    log("driver was not running at the kill", { stderr: killed.stderr, driverErr: (await sh(`tail -c 3000 ${q(t2.err)} || true`)).trim(), log: (await sh(`tail -n 5 ${q(t2.log)} | cut -c1-600`)).trim() });
    throw new Error("turn 2's driver ended before the kill");
  }
  const lostAt = Date.now();
  log("runner processes right after kill", { ps: (await sh(runnerPs)).trim() });
  const { ends: ends3 } = await followAll(host, turn2, lines2);
  check(ends3.at(-1)?.kind === "lost", "after kill -9, follow reports lost", ends3.map((e) => e.kind));
  log("lost detection", { msFromKillToLost: Date.now() - lostAt });
  check(dense(lines2), "turn 2 lines are dense through the kill", { n: lines2.length });
  check(!lines2.some((l) => l.event.type === "driver.finished"), "a killed driver wrote no terminal line");
  const start3 = await host.start(turn2);
  check(start3.kind === "lost", "start after the kill reports lost, never restarts", start3);
  log("runner processes before reap", { ps: (await sh(runnerPs)).trim() });
  const reaped = await host.reap(turn2);
  log("reap", reaped);
  check(reaped.agent === "killed", "reap SIGKILLed the frozen agent group after the SIGTERM grace", reaped);
  check(reaped.strays > 0, "reap swept the tool command running in its own process group", reaped);
  const after = (await sh(runnerPs)).trim();
  check(after === "", "no runner process (agent, claude, report-mcp, tool children) is left after reap", after);
  if (args.record) writeFileSync(`${FIXTURES}claude-0.110.1-lost.events.jsonl`, new TextDecoder().decode(await sandboxes.readFile(id, turnPaths(FACTORY_ROOT, turn2).log)));
} finally {
  if (sandboxId) {
    await sandboxes.terminate(sandboxId);
    const left = await sandboxes.listFirstPage({ status: ["creating", "running", "suspending", "suspended", "resuming"] });
    log("terminated", { sandboxId, stillAlive: left.map((s) => `${s.id} ${s.name} ${s.status}`) });
  }
  if (createdAt) log("sandbox minutes", { minutes: ((Date.now() - createdAt) / 60_000).toFixed(2) });
}
log(failures.length ? `FAILED: ${failures.join("; ")}` : "ALL CHECKS PASSED");
process.exitCode = failures.length ? 1 : 0;

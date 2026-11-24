import { SandboxGroupId, type SandboxId, TurnId } from "@factory/core";
import { parseLine } from "@factory/events";
import { type SandboxApi, SandboxClient } from "@factory/sandbox";
import { FAKE_ACP_AGENT, LocalSandboxApi } from "@factory/testing";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { BUILD_SCRIPT } from "../scripts/build";
import { type DriverBundle, type DriverHost, driverHost, loadDriverBundle, type TurnInputFields } from "./host";
import { selfOwner } from "./bin/claim";
import { DRIVER_PROTOCOL, turnPaths } from "./protocol";
import { fileURLToPath } from "node:url";

const FIXTURES = fileURLToPath(new URL("../../testing/fixtures/acp/", import.meta.url));
const FIXTURE = `${FIXTURES}claude-0.110.1-turn`;

let api: LocalSandboxApi;
let sandboxes: SandboxClient;
let sandboxId: SandboxId;
let host: DriverHost;
let root: string;
let bundle: DriverBundle;
let n = 0;

beforeAll(async () => {
  const dist = `${process.env.TMPDIR ?? "/tmp"}/driver-host-dist-${process.pid}`;
  const build = Bun.spawnSync(["bun", BUILD_SCRIPT, dist], { stderr: "pipe" });
  if (build.exitCode !== 0) throw new Error(build.stderr.toString());
  bundle = loadDriverBundle(dist);
  api = new LocalSandboxApi();
  root = `${api.root}/factory`;
  mkdirSync(`${api.root}/workspace/demo`, { recursive: true });
  const env = { FACTORY_AGENT_COMMAND: JSON.stringify(["bun", FAKE_ACP_AGENT, `${FIXTURE}.acp.jsonl`]), FACTORY_AGENT_USER: "", FACTORY_WORKSPACE_ROOT: `${api.root}/workspace` };
  sandboxes = new SandboxClient(api as unknown as SandboxApi, { pollMs: 10 });
  sandboxId = (await sandboxes.create({ name: "host-test", groupId: SandboxGroupId.parse("sbg-local000000000000000"), source: { kind: "base-image" }, networkPolicy: { type: "allow-all" }, env })).id;
  host = driverHost(sandboxes, sandboxId, { bundle, root });
  await host.install();
});
afterAll(() => api.dispose());

const newTurn = () => TurnId.parse(`turn_host_${n++}`);
const fields = (turn: TurnId, over: Partial<TurnInputFields> = {}): TurnInputFields => ({ turn_id: turn, input_id: turn, prompt: "Create hello.txt", resume: null, cwd: "/workspace/demo", model: null, ...over });

describe("DriverHost", () => {
  test("install is content-addressed: a second install uploads nothing", async () => {
    const before = api.uploads.length;
    await host.install();
    expect(api.uploads.length).toBe(before);
    expect(readFileSync(`${root}/driver/${bundle.sha12}/driver.mjs`, "utf8")).toBe(bundle.driver);
  });

  test("start on a terminated sandbox is gone, not the retryable start_failed a dropped exec gives", async () => {
    const turn = newTurn();
    api.dropNextExecs(1);
    expect((await host.start(turn)).kind).toBe("start_failed");
    const doomed = (await sandboxes.create({ name: "host-gone", groupId: SandboxGroupId.parse("sbg-local000000000000000"), source: { kind: "base-image" }, networkPolicy: { type: "allow-all" } })).id;
    await api.terminate(doomed);
    expect(await driverHost(sandboxes, doomed, { bundle, root }).start(turn)).toEqual({ kind: "gone" });
  });

  test("putInput twice writes the same bytes", async () => {
    const turn = newTurn();
    await host.putInput(turn, fields(turn));
    const first = readFileSync(turnPaths(root, turn).input, "utf8");
    await host.putInput(turn, fields(turn));
    expect(readFileSync(turnPaths(root, turn).input, "utf8")).toBe(first);
    expect(JSON.parse(first)).toMatchObject({ protocol: DRIVER_PROTOCOL, turn_id: turn });
  });

  test("a turn replayed from the live recording streams seq 1..N through a dropped segment, and ends finished", async () => {
    const turn = newTurn();
    await host.putInput(turn, fields(turn));
    expect((await host.start(turn)).kind).toBe("started");
    const lines: string[] = [];
    api.dropNextExecs(1);
    const dropped = await host.follow(turn, 0, (line) => lines.push(line));
    expect(dropped.kind).toBe("dropped");
    let end = await host.follow(turn, 0, (line) => lines.push(line), { maxMs: 30_000 });
    while (end.kind === "paused") end = await host.follow(turn, lines.length, (line) => lines.push(line));
    expect(end).toEqual({ kind: "finished" });
    const parsed = lines.map(parseLine);
    expect(parsed.map((l) => l.seq)).toEqual(parsed.map((_, i) => i + 1));
    expect(parsed.every((l) => l.kind === "event")).toBe(true);
    const live = readFileSync(`${FIXTURE}.events.jsonl`, "utf8").trim().split("\n").map(parseLine);
    const types = (ls: typeof parsed) => ls.flatMap((l) => (l.kind === "event" && l.event.type !== "agent.message" ? [l.event.type] : []));
    expect(types(parsed)).toEqual(types(live));
    expect((await host.start(turn)).kind).toBe("finished");
  });

  test("follow maps not_started, lost, paused and protocol_mismatch from the driver's exit codes", async () => {
    const notStarted = newTurn();
    await host.putInput(notStarted, fields(notStarted));
    expect(await host.follow(notStarted, 0, () => {})).toEqual({ kind: "not_started" });

    const lost = newTurn();
    await host.putInput(lost, fields(lost));
    const t = turnPaths(root, lost);
    writeFileSync(t.owner, JSON.stringify({ pid: 999_999, start_ticks: 1, boot_id: "gone", protocol: DRIVER_PROTOCOL, started_at: new Date().toISOString() }));
    expect(await host.follow(lost, 0, () => {})).toEqual({ kind: "lost" });
    expect(await host.reap(lost)).toEqual({ agent: "absent", driver: "absent", strays: 0 });

    const paused = newTurn();
    await host.putInput(paused, fields(paused));
    writeFileSync(turnPaths(root, paused).owner, JSON.stringify(selfOwner(new Date())));
    writeFileSync(turnPaths(root, paused).log, "");
    expect(await host.follow(paused, 0, () => {}, { maxMs: 300 })).toEqual({ kind: "paused" });

    const old = newTurn();
    await host.putInput(old, fields(old));
    writeFileSync(turnPaths(root, old).owner, JSON.stringify({ pid: process.pid, start_ticks: 0, boot_id: "x", protocol: DRIVER_PROTOCOL + 1, started_at: new Date().toISOString() }));
    expect((await host.follow(old, 0, () => {})).kind).toBe("protocol_mismatch");
  });

  test("a dropped exec surfaces as dropped and a terminated sandbox as gone, never as a throw", async () => {
    const turn = newTurn();
    api.dropNextExecs(1);
    expect((await host.follow(turn, 0, () => {})).kind).toBe("dropped");
    const other = new SandboxClient(api as unknown as SandboxApi, { pollMs: 10 });
    const doomed = (await other.create({ name: "doomed", groupId: SandboxGroupId.parse("sbg-local000000000000000"), source: { kind: "base-image" }, networkPolicy: { type: "allow-all" } })).id;
    await other.terminate(doomed);
    expect(await driverHost(other, doomed, { bundle, root }).follow(turn, 0, () => {})).toEqual({ kind: "gone" });
  });
});

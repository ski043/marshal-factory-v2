import { controlIdOf, SandboxGroupId, type SandboxId, TurnId } from "@factory/core";
import { parseLine } from "@factory/events";
import { type SandboxApi, SandboxClient } from "@factory/sandbox";
import { FAKE_ACP_AGENT, LocalSandboxApi } from "@factory/testing";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { BUILD_SCRIPT } from "../scripts/build";
import { ChangeSetRefused, type DriverBundle, type DriverHost, driverHost, loadDriverBundle, type TurnInputFields } from "./host";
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
const fields = (turn: TurnId, over: Partial<TurnInputFields> = {}): TurnInputFields => ({ turn_id: turn, input_id: turn, prompt: "Create hello.txt", resume: null, cwd: "/workspace/demo", model: null, harness: "claude", auth: { kind: "proxy", base_url: "https://factory.test/api/llm", token: `sft1.dHVybg.${"A".repeat(43)}` }, ...over });

describe("DriverHost", () => {
  test("install is content-addressed: a second install uploads nothing", async () => {
    const before = api.uploads.length;
    await host.install();
    expect(api.uploads.length).toBe(before);
    expect(readFileSync(`${root}/driver/${bundle.sha12}/driver.mjs`, "utf8")).toBe(bundle.driver);
  });

  test("a dropped exec at start throws for the caller to retry, never a start_failed the driver did not say; a terminated sandbox is gone", async () => {
    const turn = newTurn();
    api.dropNextExecs(1);
    await expect(host.start(turn)).rejects.toThrow("socket hang up");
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

  test("a steer into the recorded turn: the real driver cancels, prompts the steer in the same session, and the turn ends finished, seq 1..N once each", async () => {
    const env = { FACTORY_AGENT_COMMAND: JSON.stringify(["env", "FAKE_ACP_DELAY_MS=50", "bun", FAKE_ACP_AGENT, `${FIXTURE}.acp.jsonl`]), FACTORY_AGENT_USER: "", FACTORY_WORKSPACE_ROOT: `${api.root}/workspace` };
    const slow = (await sandboxes.create({ name: "host-steer", groupId: SandboxGroupId.parse("sbg-local000000000000000"), source: { kind: "base-image" }, networkPolicy: { type: "allow-all" }, env })).id;
    const steerHost = driverHost(sandboxes, slow, { bundle, root, record: true });
    const turn = newTurn();
    await steerHost.putInput(turn, fields(turn));
    expect((await steerHost.start(turn)).kind).toBe("started");
    const controlId = controlIdOf("steer", new Date(), "host-steer");
    const lines: string[] = [];
    const writes: Promise<void>[] = [];
    let end = await steerHost.follow(turn, 0, (line) => {
      lines.push(line);
      if (lines.length === 3) writes.push(steerHost.control(turn, { type: "steer", control_id: controlId, message: "also add a README" }));
    }, { maxMs: 30_000 });
    while (end.kind === "paused") end = await steerHost.follow(turn, lines.length, (line) => lines.push(line), { maxMs: 30_000 });
    await Promise.all(writes);
    expect(end).toEqual({ kind: "finished" });
    const events = lines.map(parseLine).flatMap((l) => (l.kind === "event" ? [l] : []));
    expect(events.map((l) => l.seq)).toEqual(lines.map((_, i) => i + 1));
    const prompts = events.flatMap((l) => (l.event.type === "prompt.sent" ? [l.event.payload] : []));
    expect(prompts.map((p) => [p.source, p.input_id])).toEqual([
      ["turn", turn],
      ["steer", controlId],
    ]);
    const received = events.findIndex((l) => l.event.type === "control.received");
    expect(received).toBeGreaterThan(-1);
    expect(events.findIndex((l) => l.event.type === "prompt.sent" && l.event.payload.source === "steer")).toBeGreaterThan(received);
    expect(events.at(-1)?.event).toMatchObject({ type: "driver.finished", payload: { stop: "end_turn", stopped_by: null } });
    const sessions = readFileSync(turnPaths(root, turn).acp, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { dir: string; frame: { method?: string; params?: { sessionId?: string } } });
    const prompted = sessions.flatMap((r) => (r.dir === "out" && r.frame.method === "session/prompt" ? [r.frame.params?.sessionId] : []));
    expect(prompted).toHaveLength(2);
    expect(new Set(prompted).size).toBe(1);
  }, 30_000);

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

  describe("changes", () => {
    const dir = () => `${api.root}/workspace/changes`;
    const gitAt = (cwd: string, ...args: string[]) => {
      const run = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, stderr: "pipe", env: { ...process.env } });
      if (run.exitCode !== 0) throw new Error(run.stderr.toString());
      return run.stdout.toString().trim();
    };
    const git = (...args: string[]) => gitAt(dir(), ...args);
    const b64 = (text: string | Buffer) => Buffer.from(text).toString("base64");
    let base: string;
    let turn: TurnId;

    beforeAll(async () => {
      mkdirSync(dir(), { recursive: true });
      git("init", "-q", "-b", "main");
      writeFileSync(`${dir()}/README.md`, "hello\n");
      writeFileSync(`${dir()}/old.txt`, "remove me\n");
      writeFileSync(`${dir()}/build.sh`, "make\n");
      chmodSync(`${dir()}/build.sh`, 0o755);
      writeFileSync(`${dir()}/.gitignore`, "dist/\n");
      git("add", "-A");
      git("commit", "-q", "-m", "base");
      base = git("rev-parse", "HEAD");
      turn = newTurn();
      await host.putInput(turn, fields(turn, { cwd: "/workspace/changes" }));
    });

    test("an add, a modify, a delete, an exec-bit change, a symlink and a 1 MiB file come back through the file with their modes", async () => {
      const big = randomBytes(1024 * 1024);
      writeFileSync(`${dir()}/README.md`, "HELLO\n");
      rmSync(`${dir()}/old.txt`);
      chmodSync(`${dir()}/build.sh`, 0o644);
      mkdirSync(`${dir()}/scripts`, { recursive: true });
      writeFileSync(`${dir()}/scripts/run.sh`, "#!/bin/sh\necho hi\n");
      chmodSync(`${dir()}/scripts/run.sh`, 0o755);
      symlinkSync("scripts/run.sh", `${dir()}/latest`);
      writeFileSync(`${dir()}/big.bin`, big);
      mkdirSync(`${dir()}/dist`, { recursive: true });
      writeFileSync(`${dir()}/dist/ignored.js`, "built\n");
      git("add", "README.md");
      const agentIndex = git("status", "--porcelain");

      const { set } = await host.changes(turn, base);

      expect(set).toEqual({
        baseSha: base,
        truncated: false,
        markers: [],
        files: [
          { path: "README.md", mode: "100644", contentBase64: b64("HELLO\n") },
          { path: "big.bin", mode: "100644", contentBase64: b64(big) },
          { path: "build.sh", mode: "100644", contentBase64: b64("make\n") },
          { path: "latest", mode: "120000", contentBase64: b64("scripts/run.sh") },
          { path: "old.txt", deleted: true },
          { path: "scripts/run.sh", mode: "100755", contentBase64: b64("#!/bin/sh\necho hi\n") },
        ],
      });
      expect(git("status", "--porcelain"), "the agent's own index is untouched").toBe(agentIndex);
    });

    test("past maxFiles, maxFileBytes or maxBytes the set is truncated and carries no files", async () => {
      const limits = { maxFiles: 100, maxBytes: 10 * 1024 * 1024, maxFileBytes: 10 * 1024 * 1024 };
      expect((await host.changes(turn, base, { ...limits, maxFiles: 5 })).set).toEqual({ baseSha: base, files: [], truncated: true, markers: [] });
      expect((await host.changes(turn, base, { ...limits, maxFileBytes: 1024 })).set).toEqual({ baseSha: base, files: [], truncated: true, markers: [] });
      expect((await host.changes(turn, base, { ...limits, maxBytes: 1024 * 1024 })).set).toEqual({ baseSha: base, files: [], truncated: true, markers: [] });
      expect((await host.changes(turn, base, limits)).set.files).toHaveLength(6);
    });

    test("no command the agent configured runs while the changes are collected", async () => {
      const at = `${api.root}/workspace/hostile`;
      const ran = `${api.root}/hostile-ran`;
      const hooks = `${api.root}/hostile-hooks`;
      mkdirSync(at, { recursive: true });
      gitAt(at, "init", "-q", "-b", "main");
      writeFileSync(`${at}/a.txt`, "a\n");
      gitAt(at, "add", "-A");
      gitAt(at, "commit", "-q", "-m", "base");
      const sha = gitAt(at, "rev-parse", "HEAD");
      const mark = (name: string) => `sh -c 'echo ${name} >> ${ran}; cat'`;
      for (const [key, value] of [
        ["filter.evil.clean", mark("clean")],
        ["filter.evil.smudge", mark("smudge")],
        ["filter.evil.process", mark("process")],
        ["filter.evil.required", "true"],
        ["diff.evil.textconv", mark("textconv")],
        ["diff.external", mark("external")],
        ["core.hooksPath", hooks],
        ["core.fsmonitor", mark("fsmonitor")],
        ["include.path", `${at}/.git/more-config`],
      ])
        gitAt(at, "config", key!, value!);
      writeFileSync(`${at}/.git/more-config`, `[core]\n\tfsmonitor = ${mark("included")}\n`);
      mkdirSync(hooks, { recursive: true });
      mkdirSync(`${at}/.git/hooks`, { recursive: true });
      for (const dir of [hooks, `${at}/.git/hooks`])
        for (const hook of ["post-index-change", "pre-commit", "reference-transaction"]) {
          writeFileSync(`${dir}/${hook}`, `#!/bin/sh\necho ${hook} >> ${ran}\n`);
          chmodSync(`${dir}/${hook}`, 0o755);
        }
      writeFileSync(`${at}/.gitattributes`, "* filter=evil diff=evil\n");
      writeFileSync(`${at}/a.txt`, "changed\n");
      writeFileSync(`${at}/new.txt`, "new\n");
      const hostile = newTurn();
      await host.putInput(hostile, fields(hostile, { cwd: "/workspace/hostile" }));

      const { set } = await host.changes(hostile, sha);

      expect(existsSync(ran) ? readFileSync(ran, "utf8") : "", "no agent-configured command ran").toBe("");
      expect(set).toEqual({
        baseSha: sha,
        truncated: false,
        markers: [],
        files: [
          { path: ".gitattributes", mode: "100644", contentBase64: b64("* filter=evil diff=evil\n") },
          { path: "a.txt", mode: "100644", contentBase64: b64("changed\n") },
          { path: "new.txt", mode: "100644", contentBase64: b64("new\n") },
        ],
      });
    });

    test("a submodule entry refuses the change set instead of dropping out of it", async () => {
      const at = `${api.root}/workspace/nested`;
      mkdirSync(at, { recursive: true });
      gitAt(at, "init", "-q", "-b", "main");
      writeFileSync(`${at}/a.txt`, "a\n");
      gitAt(at, "add", "-A");
      gitAt(at, "commit", "-q", "-m", "base");
      const sha = gitAt(at, "rev-parse", "HEAD");
      mkdirSync(`${at}/vendor/lib`, { recursive: true });
      gitAt(`${at}/vendor/lib`, "init", "-q", "-b", "main");
      writeFileSync(`${at}/vendor/lib/x.txt`, "x\n");
      gitAt(`${at}/vendor/lib`, "add", "-A");
      gitAt(`${at}/vendor/lib`, "commit", "-q", "-m", "lib");
      const nested = newTurn();
      await host.putInput(nested, fields(nested, { cwd: "/workspace/nested" }));
      const refused = host.changes(nested, sha);
      await expect(refused).rejects.toBeInstanceOf(ChangeSetRefused);
      await expect(refused).rejects.toThrow(/submodule entries, which the factory can't push: vendor\/lib/);
    });

    test("a workspace still at its base has no changes", async () => {
      const clean = newTurn();
      const at = `${api.root}/workspace/clean`;
      mkdirSync(at, { recursive: true });
      gitAt(at, "init", "-q", "-b", "main");
      writeFileSync(`${at}/a.txt`, "a\n");
      gitAt(at, "add", "-A");
      gitAt(at, "commit", "-q", "-m", "base");
      const sha = gitAt(at, "rev-parse", "HEAD");
      await host.putInput(clean, fields(clean, { cwd: "/workspace/clean" }));
      expect(await host.changes(clean, sha)).toEqual({ set: { baseSha: sha, files: [], truncated: false, markers: [] }, containsBase: true });
      gitAt(at, "checkout", "-q", "-b", "elsewhere");
      gitAt(at, "commit", "-q", "--allow-empty", "-m", "off main");
      const elsewhere = gitAt(at, "rev-parse", "HEAD");
      gitAt(at, "checkout", "-q", "main");
      expect((await host.changes(clean, elsewhere)).containsBase, "HEAD lacks a commit made off its history").toBe(false);
      gitAt(at, "checkout", "-q", "--orphan", "unborn");
      await expect(host.changes(clean, sha), "a HEAD git cannot read fails the command instead of answering false").rejects.toThrow();
      gitAt(at, "checkout", "-q", "main");
    });

    test("markers name only files that add conflict marker lines their base does not hold", async () => {
      const marked = newTurn();
      const at = `${api.root}/workspace/marked`;
      mkdirSync(at, { recursive: true });
      gitAt(at, "init", "-q", "-b", "main");
      writeFileSync(`${at}/fixture.txt`, "<<<<<<< ours\nkept on main\n>>>>>>> theirs\n");
      writeFileSync(`${at}/app.ts`, "export {};\n");
      gitAt(at, "add", "-A");
      gitAt(at, "commit", "-q", "-m", "base");
      const sha = gitAt(at, "rev-parse", "HEAD");
      await host.putInput(marked, fields(marked, { cwd: "/workspace/marked" }));
      writeFileSync(`${at}/fixture.txt`, "<<<<<<< ours\nedited on the branch\n>>>>>>> theirs\n");
      expect((await host.changes(marked, sha)).set.markers, "the fixture's markers were already on the base").toEqual([]);
      writeFileSync(`${at}/app.ts`, "<<<<<<< HEAD\nexport const a = 1;\n=======\nexport const a = 2;\n>>>>>>> origin/main\n");
      writeFileSync(`${at}/new.ts`, ">>>>>>> origin/main\n");
      writeFileSync(`${at}/fixture.txt`, "<<<<<<< ours\n<<<<<<< ours\nedited twice\n>>>>>>> theirs\n");
      expect((await host.changes(marked, sha)).set.markers).toEqual(["app.ts", "fixture.txt", "new.ts"]);
    });
  });
});

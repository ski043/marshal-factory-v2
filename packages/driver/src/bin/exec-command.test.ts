import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { BUILD_SCRIPT } from "../../scripts/build";

const IMAGE = "node:24-bookworm-slim";
const DIST = "/srv/factory/driver/test";
/** Not 1000 (the image's node user), 1001 (the CI runner), 4243 (lens-contained.test.ts) or the uids above 100000 (contained.test.ts): RLIMIT_NPROC counts a uid across the whole kernel. */
const RUNNER_UID = 4244;
let calls = 0;
const freshId = () => `cmd_${"abcdefghijklmnopqrstuvwxyz234567"[calls++ % 32]!.repeat(24)}`;

let container = "";
let dist = "";

function docker(args: string[]): string {
  const result = spawnSync("docker", args, { encoding: "utf8" });
  if (result.error || result.status !== 0) throw new Error(`docker ${args.slice(0, 3).join(" ")}: ${result.error?.message ?? result.stderr.trim()}`);
  return result.stdout;
}

const root = (script: string) => docker(["exec", container, "bash", "-c", script]);

const execArgs = (text: string, opts: { workspace?: string; wallMs?: number; id?: string }) => [
  opts.id ?? freshId(),
  opts.workspace ?? "/workspace/demo",
  Buffer.from(text).toString("base64"),
  ...(opts.wallMs ? ["--wall-ms", String(opts.wallMs)] : []),
];

function driver(verb: string, args: string[], env: string[] = []) {
  const started = Date.now();
  const result = spawnSync("docker", ["exec", ...env.flatMap((e) => ["-e", e]), container, "node", `${DIST}/driver.mjs`, verb, ...args], { encoding: "utf8", timeout: 60_000 });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr, ms: Date.now() - started };
}

const execCommand = (text: string, opts: { workspace?: string; wallMs?: number; env?: string[]; id?: string } = {}) => driver("exec-command", execArgs(text, opts), opts.env);

/** The image has no procps. */
const LIVE = `const fs = require("fs");
for (const pid of fs.readdirSync("/proc").filter((name) => /^\\d+$/.test(name))) {
  try {
    const stat = fs.readFileSync("/proc/" + pid + "/stat", "latin1");
    if (stat.slice(stat.lastIndexOf(")") + 2)[0] === "Z") continue;
    console.log(pid + " " + fs.readFileSync("/proc/" + pid + "/cmdline", "latin1").split("\\0").join(" ").trim());
  } catch {}
}`;

const live = () =>
  docker(["exec", container, "node", "-e", LIVE])
    .trim()
    .split("\n")
    .map((line) => ({ pid: Number(line.slice(0, line.indexOf(" "))), args: line.slice(line.indexOf(" ") + 1) }));

const sleeps = () =>
  live()
    .map((p) => p.args)
    .filter((args) => /^sleep 3\d{3}$/.test(args))
    .sort();

const killSleeps = () => {
  for (const p of live().filter((p) => /^sleep 3\d{3}$/.test(p.args))) root(`kill -9 ${p.pid} || true`);
};

async function until(check: () => boolean, ms = 10_000) {
  for (const end = Date.now() + ms; !check(); await Bun.sleep(100)) if (Date.now() > end) throw new Error("timed out waiting");
}

beforeAll(() => {
  dist = mkdtempSync(`${tmpdir()}/exec-command-`);
  chmodSync(dist, 0o755);
  const build = spawnSync("bun", [BUILD_SCRIPT, dist], { stdio: ["ignore", "ignore", "pipe"] });
  if (build.status !== 0) throw new Error(`building the driver failed: ${build.stderr.toString()}`);
  container = docker(["run", "-d", "--rm", "--init", "--label", "software-factory-test=1", "-e", "ROOT_SECRET=hunter2", "-v", `${dist}:${DIST}:ro`, IMAGE, "sleep", "infinity"]).trim();
  spawn("sh", ["-c", `while kill -0 ${process.pid} 2>/dev/null; do sleep 1; done; docker rm -f ${container}`], { detached: true, stdio: "ignore" }).unref();
  root(`useradd --uid ${RUNNER_UID} --create-home --user-group runner && install -d -o runner -g runner /workspace/demo && ln -s /root /workspace/link`);
}, 120_000);

afterAll(() => {
  if (container) spawnSync("docker", ["rm", "-f", container]);
  if (dist) rmSync(dist, { recursive: true, force: true });
});

describe("driver exec-command as root in a Debian container", () => {
  test("runs as the agent uid and never root, the environment holds PATH, HOME and the command's marker only, and a 3 s command is killed at a 2 s wall (120 s in production)", () => {
    const who = execCommand(
      [
        "echo uid=$(id -u) groups=$(id -G) cwd=$(pwd) stdin=$(readlink /proc/$$/fd/0)",
        "echo spawned=$(awk '/^Uid:/ {print $2\",\"$3\",\"$4\",\"$5}' /proc/$PPID/status) $(awk '/^Groups:/ {$1=\"\"; print \"supplementary=[\"$0\"]\"}' /proc/$PPID/status)",
        "tr '\\0' '\\n' < /proc/$PPID/environ | sort | sed 's/^/env /'",
        "echo to-stderr >&2",
        "exit 7",
      ].join("\n"),
    );
    expect(who.code).toBe(7);
    expect(who.stderr).toBe("to-stderr\n");
    const lines = who.stdout.trim().split("\n");
    expect(lines[0]).toBe(`uid=${RUNNER_UID} groups=${RUNNER_UID} cwd=/workspace/demo stdin=/dev/null`);
    expect(lines[1], "timeout, the process the verb spawned, has the agent's uid everywhere and no supplementary group").toBe(`spawned=${Array(4).fill(RUNNER_UID).join(",")} supplementary=[]`);
    expect(lines.slice(2)).toEqual([expect.stringMatching(/^env FACTORY_COMMAND=cmd_[a-z2-7]{24}$/), `env HOME=/home/runner`, expect.stringMatching(/^env PATH=\/\S+$/)]);

    const wall = execCommand("echo start; sleep 3; echo late", { wallMs: 2_000 });
    expect(wall).toMatchObject({ code: 124, stdout: "start\n" });
    expect(wall.ms).toBeGreaterThanOrEqual(2_000);
    expect(wall.ms).toBeLessThan(3_000);

    const stubborn = execCommand("trap '' TERM; echo start; sleep 30", { wallMs: 1_000 });
    expect(stubborn, "a command that ignores TERM is killed 5 s after the wall").toMatchObject({ code: 137, stdout: "start\n" });
    expect(stubborn.ms).toBeGreaterThanOrEqual(6_000);
    expect(stubborn.ms).toBeLessThan(9_000);
  }, 60_000);

  test("refuses to run as root, and refuses a workspace that is a link, before anything runs", () => {
    const asRoot = execCommand("touch /tmp/ran-as-root", { env: ["FACTORY_AGENT_USER="] });
    expect(asRoot.code).not.toBe(0);
    expect(asRoot.stderr).toContain("never runs as root");
    const linked = execCommand("touch /tmp/ran-in-link", { workspace: "/workspace/link" });
    expect(linked.code).toBe(2);
    expect(linked.stderr).toContain("not a directory");
    expect(root("ls -A /tmp")).toBe("");
  }, 30_000);

  test("a command id runs at most once, even when the exec is repeated", () => {
    const id = freshId();
    expect(execCommand("echo ran >> /workspace/demo/once.log", { id })).toMatchObject({ code: 0 });
    const again = execCommand("echo ran >> /workspace/demo/once.log", { id });
    expect(again.code).toBe(4);
    expect(again.stderr).toContain("runs at most once");
    expect(root("cat /workspace/demo/once.log")).toBe("ran\n");
    expect(root(`stat -c %U:%a /srv/factory/commands`).trim(), "the markers are root's alone").toBe("root:700");
  }, 30_000);

  test("passes the text through unquoted, and a background process holding the output does not hold the exec", () => {
    const text = `printf '%s\\n' "it's \\"quoted\\" $HOME" '$(no expansion)'\nsleep 20 &\necho done`;
    const quoted = execCommand(text);
    expect(quoted).toMatchObject({ code: 0, stdout: `it's "quoted" /home/runner\n$(no expansion)\ndone\n` });
    expect(quoted.ms).toBeLessThan(5_000);
  }, 30_000);

  test("nothing the command started outlives it, in any session or group, and an agent process it did not start lives on", () => {
    killSleeps();
    root("runuser -u runner -- setsid sleep 3001 </dev/null >/dev/null 2>&1 &");
    const ended = execCommand("setsid sleep 3002 </dev/null >/dev/null 2>&1 &\nnohup sleep 3003 >/dev/null 2>&1 &\nsleep 3004 &\necho done");
    expect(ended).toMatchObject({ code: 0, stdout: "done\n" });
    const walled = execCommand("setsid sleep 3005 </dev/null >/dev/null 2>&1 &\nsleep 30", { wallMs: 1_000 });
    expect(walled.code).toBe(124);
    expect(sleeps()).toEqual(["sleep 3001"]);
  }, 30_000);

  test("stop-command kills a command whose driver was killed, and a stopped or never-run id never runs after", async () => {
    killSleeps();
    const id = freshId();
    const orphaned = spawn("docker", ["exec", container, "node", `${DIST}/driver.mjs`, "exec-command", ...execArgs("setsid sleep 3011 </dev/null >/dev/null 2>&1 &\nsleep 3012", { id })], { stdio: "ignore" });
    await until(() => sleeps().length === 2);
    for (const p of live().filter((p) => p.args.includes(`exec-command ${id}`))) root(`kill -9 ${p.pid}`);
    await new Promise((done) => orphaned.once("exit", done));
    expect(sleeps(), "a killed driver leaves its command running").toEqual(["sleep 3011", "sleep 3012"]);

    expect(driver("stop-command", [id])).toMatchObject({ code: 0 });
    expect(sleeps()).toEqual([]);
    expect(execCommand("echo ran >> /workspace/demo/stopped.log", { id })).toMatchObject({ code: 4 });

    const repeated = freshId();
    const first = spawn("docker", ["exec", container, "node", `${DIST}/driver.mjs`, "exec-command", ...execArgs("sleep 3013", { id: repeated })], { stdio: "ignore" });
    await until(() => sleeps().length === 1);
    expect(execCommand("sleep 3014", { id: repeated }), "an exec the API repeated answers 4").toMatchObject({ code: 4 });
    expect(sleeps(), "and stops the run its lost stream started, so the command's end holds no live process").toEqual([]);
    await new Promise((done) => first.once("exit", done));

    const never = freshId();
    expect(driver("stop-command", [never])).toMatchObject({ code: 0 });
    expect(execCommand("echo ran >> /workspace/demo/stopped.log", { id: never })).toMatchObject({ code: 4 });
    expect(root("ls /workspace/demo")).not.toContain("stopped.log");
  }, 60_000);
});

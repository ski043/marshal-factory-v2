import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { BUILD_SCRIPT, LENS } from "../../scripts/build";
import type { InspectLimits } from "./lens";

const IMAGE = "node:24-bookworm-slim";
const DIST = "/srv/lens";
/** Not 1000 (the image's node user), 1001 (the CI runner) or the uids above 100000 (contained.test.ts): RLIMIT_NPROC counts a uid across the whole kernel. */
const RUNNER_UID = 4243;
const LIMITS: InspectLimits = { files: 200, diffBytes: 512 * 1_024, fileDiffBytes: 64 * 1_024, fileBytes: 256 * 1_024, treeEntries: 5_000 };
const ORIGINAL = "ROOT ONLY ORIGINAL";

let container = "";
let dist = "";
let base = "";
let attackBase = "";

function docker(args: string[], input?: string): string {
  const result = spawnSync("docker", args, { encoding: "utf8", input, maxBuffer: 64 * 1024 * 1024 });
  if (result.error || result.status !== 0) throw new Error(`docker ${args.slice(0, 3).join(" ")}: ${result.error?.message ?? result.stderr.trim()}`);
  return result.stdout;
}

const root = (script: string, input?: string) => docker(["exec", "-i", container, "bash", "-c", script], input);
const runner = (script: string, cwd = "/workspace") => docker(["exec", "-u", "runner", "-w", cwd, container, "bash", "-c", script]);

const PLANTER = `import { readdirSync, renameSync, symlinkSync } from "node:fs";
const [mode, ms] = process.argv.slice(2);
const end = Date.now() + Number(ms);
const links = { patch: [["patch", "/root-victim.txt"]], index: [["index", "/root-victim.txt"]], dir: [["into-victim-dir", "/root-victim-dir"]], objects: [] }[mode];
let planted = 0;
while (Date.now() < end) {
  let scratches = [];
  try {
    scratches = readdirSync("/tmp").filter((name) => name.startsWith("factory-lens-"));
  } catch {}
  for (const scratch of scratches) {
    let subs = ["work", "index.d", "objects", "refs"];
    try {
      subs = [...new Set([...subs, ...readdirSync("/tmp/" + scratch)])];
    } catch {}
    for (const sub of subs) {
      const at = "/tmp/" + scratch + "/" + sub;
      for (const [name, target] of links) {
        try {
          symlinkSync(target, at + "/" + name);
          planted++;
        } catch {}
      }
      if (mode !== "objects") continue;
      try {
        renameSync(at + "/objects", at + "/objects.real");
        symlinkSync("/root-victim-dir", at + "/objects");
        planted++;
      } catch {}
    }
  }
}
console.log(planted);
`;

const request = (verb: object, workspace = "/workspace", at = base) => JSON.stringify({ workspace, base: at, limits: LIMITS, ...verb });
const inspectLoop = (requests: string[]) =>
  root(`for req in ${requests.map((req) => `'${req}'`).join(" ")}; do node --input-type=module - "$req" < ${DIST}/${LENS.name} 2>/dev/null || echo '{"ok":false}'; done`)
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { ok: boolean; value?: { files?: { path: string; notices: { reason: string }[] }[] } });

const fingerprint = () => root("cd /workspace/.git && find . -printf '%p %m %s %T@ %C@ %i %u\\n' | sort | sha256sum");
const resetVictims = () =>
  root(
    `printf '${ORIGINAL}' > /root-victim.txt && chmod 600 /root-victim.txt && rm -rf /root-victim-dir && install -d -m 0700 /root-victim-dir && touch /root-victim-dir/keep && chown -R root:root /root-victim-dir`,
  );
const victims = () => root("stat -c '%u %a %s' /root-victim.txt /root-victim-dir /root-victim-dir/keep && cat /root-victim.txt");

beforeAll(() => {
  dist = mkdtempSync(`${tmpdir()}/lens-contained-`);
  chmodSync(dist, 0o755);
  const build = spawnSync("bun", [BUILD_SCRIPT, dist], { stdio: ["ignore", "ignore", "pipe"] });
  if (build.status !== 0) throw new Error(`building the inspector failed: ${build.stderr.toString()}`);
  container = docker(["run", "-d", "--rm", "--init", "--label", "software-factory-test=1", "-v", `${dist}:${DIST}:ro`, IMAGE, "sleep", "infinity"]).trim();
  spawn("sh", ["-c", `while kill -0 ${process.pid} 2>/dev/null; do sleep 1; done; docker rm -f ${container}`], { detached: true, stdio: "ignore" }).unref();
  root(`apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends git >/dev/null`);
  root(`useradd --uid ${RUNNER_UID} --create-home --user-group runner && install -d -o runner -g runner /workspace /attack`);
  runner(
    "git init -q && printf 'one\\n' > a.txt && printf 'locked\\n' > locked.txt && git add -A && git -c user.email=t@example.com -c user.name=t commit -qm base && printf 'two\\n' > a.txt && printf 'changed\\n' > locked.txt && chmod 000 locked.txt && printf 'fresh\\n' > new.txt",
  );
  base = runner("git rev-parse HEAD").trim();
  runner("git init -q && printf 'one\\n' > a.txt && git add -A && git -c user.email=t@example.com -c user.name=t commit -qm base && printf 'two\\n' > a.txt", "/attack");
  attackBase = runner("git rev-parse HEAD", "/attack").trim();
}, 240_000);

afterAll(() => {
  if (container) spawnSync("docker", ["rm", "-f", container]);
  if (dist) rmSync(dist, { recursive: true, force: true });
});

describe("the inspector as root with git as the agent uid, in a Debian container", () => {
  test("reads as the agent uid, leaves the agent's .git and /tmp as they were", () => {
    const before = fingerprint();
    const [diff, tree, file] = inspectLoop([request({ verb: "diff" }), request({ verb: "tree", rev: "work" }), request({ verb: "file", rev: "work", path: "new.txt" })]);
    expect(diff?.value?.files?.map((entry) => [entry.path, entry.notices.map((notice) => notice.reason)])).toEqual([
      ["a.txt", []],
      ["locked.txt", ["unreadable"]],
      ["new.txt", []],
    ]);
    expect(tree?.ok).toBe(true);
    expect(file).toMatchObject({ ok: true, value: { text: "fresh\n" } });
    expect(fingerprint()).toBe(before);
    expect(root("ls -A /tmp")).toBe("");
  }, 60_000);

  test.each(["patch", "objects", "index", "dir"])(
    "an agent planting %p links into the inspector's scratch dirs cannot make root write, chown or delete through them",
    async (mode) => {
      resetVictims();
      const before = victims();
      const planter = spawn("docker", ["exec", "-i", "-u", "runner", container, "node", "--input-type=module", "-", mode, "5000"], { stdio: ["pipe", "pipe", "inherit"] });
      let planted = "";
      planter.stdout.on("data", (chunk) => (planted += chunk));
      const exited = new Promise((resolve) => planter.on("close", resolve));
      planter.stdin.end(PLANTER);
      await sleep(1_000);
      const replies = inspectLoop(Array.from({ length: 20 }, () => request({ verb: "diff" }, "/attack", attackBase)));
      await exited;
      expect(replies.length).toBe(20);
      expect(planted.trim(), "the planter ran to its end and counted its links").toMatch(/^\d+$/);
      expect(victims()).toBe(before);
      expect(before).toContain(ORIGINAL);
    },
    120_000,
  );
});

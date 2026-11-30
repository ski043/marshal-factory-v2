import { SandboxId } from "@factory/core";
import type { SandboxApi } from "@factory/sandbox";
import { LocalSandboxApi } from "@factory/testing";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { BUILD_SCRIPT } from "../scripts/build";
import { createLens, inspectorCommand, type InspectorScript, LENS_LIMITS, type LensSlot, loadLensScript, WorkspacePath } from "./lens";

const LLM_TOKEN = `sft1.turn_${"a".repeat(24)}.${"B".repeat(43)}`;
const clock = () => new Date("2026-11-29T12:00:00Z");

let parent = "";
let script: InspectorScript;
let local: LocalSandboxApi;
let sandboxId: SandboxId;
beforeAll(async () => {
  parent = mkdtempSync(`${tmpdir()}/lens-host-`);
  const build = spawnSync("bun", [BUILD_SCRIPT, `${parent}/dist`], { stdio: ["ignore", "ignore", "pipe"] });
  if (build.status !== 0) throw new Error(`building the inspector failed: ${build.stderr.toString()}`);
  script = loadLensScript(`${parent}/dist`);
  local = new LocalSandboxApi({ FACTORY_AGENT_USER: "" });
  sandboxId = SandboxId.parse(((await local.create({})) as { id: string }).id);
});
afterAll(() => {
  local?.dispose();
  rmSync(parent, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

function slotWith(files: Record<string, string>): LensSlot {
  const dir = mkdtempSync(`${parent}/ws-`);
  git(dir, "init", "-q");
  writeFileSync(`${dir}/README.md`, "hello\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "base");
  for (const [path, text] of Object.entries(files)) writeFileSync(`${dir}/${path}`, text);
  return { sandboxId, workspace: dir, base: git(dir, "rev-parse", "HEAD") };
}

const fakeExec = (exec: SandboxApi["exec"]): SandboxApi => ({ ...(local as unknown as SandboxApi), exec });
const replying = (stdout: string, code = 0) =>
  fakeExec(async () =>
    (async function* () {
      yield { type: "output", stream: "stdout", data: stdout };
      yield { type: "exit", exit_code: code };
    })(),
  );

describe("the Lens", () => {
  test("the reply parses into domain types through one inline exec, and nothing is uploaded", async () => {
    const lens = createLens(local as unknown as SandboxApi, { clock, script: () => script });
    const slot = slotWith({ "notes.txt": "naïve ünïcode\n" });
    const before = local.uploads.length;
    const diff = await lens.diff(slot);
    expect(diff).toEqual({
      ok: true,
      takenAt: clock(),
      value: { base: slot.base, omitted: 0, truncated: false, files: [{ path: "notes.txt", status: "added", binary: false, additions: 1, deletions: 0, hunks: [{ header: "@@ -0,0 +1 @@", lines: [{ kind: "add", text: "naïve ünïcode" }] }], notices: [] }] },
    });
    expect(await lens.tree(slot, "base")).toMatchObject({ ok: true, value: { rev: "base", entries: [{ path: "README.md", kind: "file", size: 6, changed: null }] } });
    expect(await lens.file(slot, WorkspacePath.parse("README.md"), "base")).toMatchObject({ ok: true, value: { text: "hello\n", truncated: false } });
    expect(await lens.file(slot, WorkspacePath.parse("gone.txt"), "work")).toMatchObject({ ok: false, refusal: "not_found" });
    expect(local.uploads.length).toBe(before);
    expect(local.execs.at(-1)).toStartWith("node --input-type=module - ");
  });

  test("planted ANSI, U+202E, <script> and an sft1. token come back marked and redacted", async () => {
    const lens = createLens(local as unknown as SandboxApi, { clock, script: () => script });
    const slot = slotWith({ "evil.txt": `\u001b[31mred\u001b[0m admin‮gnp.exe <script>alert(1)</script> ${LLM_TOKEN}\n` });
    const text = "red admin⟦U+202E⟧gnp.exe <script>alert(1)</script> [redacted]";
    expect(await lens.diff(slot)).toMatchObject({ ok: true, value: { files: [{ path: "evil.txt", hunks: [{ lines: [{ kind: "add", text }] }] }] } });
    expect(await lens.file(slot, WorkspacePath.parse("evil.txt"), "work")).toMatchObject({ ok: true, value: { text: `${text}\n` } });
  });

  test("a PEM private key in a diff is redacted on every line, and each line keeps its kind", async () => {
    const lens = createLens(local as unknown as SandboxApi, { clock, script: () => script });
    const key = ["-----BEGIN OPENSSH PRIVATE KEY-----", "b3BlbnNzaC1rZXktdjEAAAAABG5vbmU=", "SECRETSECRETSECRET", "-----END OPENSSH PRIVATE KEY-----"];
    const slot = slotWith({ id_ed25519: `${key.join("\n")}\n` });
    const diff = await lens.diff(slot);
    expect(diff).toMatchObject({ ok: true, value: { files: [{ path: "id_ed25519", additions: 4, hunks: [{ lines: key.map(() => ({ kind: "add", text: "[redacted]" })) }] }] } });
  });

  test("a malformed reply is unreachable, a gone sandbox expired, a slow one timeout", async () => {
    const slot: LensSlot = { sandboxId, workspace: "/workspace/x", base: "a".repeat(40) };
    expect(await createLens(replying("not json"), { clock, script: () => script }).diff(slot)).toMatchObject({ ok: false, refusal: "unreachable" });
    expect(await createLens(replying(JSON.stringify({ ok: true, value: { base: "nope" }, timings: { readTreeMs: 0, hashMs: 0, queryMs: 0 } })), { clock, script: () => script }).diff(slot)).toMatchObject({ ok: false, refusal: "unreachable" });
    expect(await createLens(replying("", 1), { clock, script: () => script }).diff(slot)).toMatchObject({ ok: false, refusal: "unreachable" });
    const gone = fakeExec(async () => {
      throw Object.assign(new Error("not found"), { statusCode: 404 });
    });
    expect(await createLens(gone, { clock, script: () => script }).diff(slot)).toMatchObject({ ok: false, refusal: "expired" });
    const terminated = fakeExec(async () => {
      throw Object.assign(new Error(`Failed to get connect token: sandbox ${sandboxId} was terminated at 2026-11-30T03:10:16Z`), { statusCode: 409, code: "sandbox_not_running", sandboxStatus: "terminated" });
    });
    expect(await createLens(terminated, { clock, script: () => script }).diff(slot), "the SDK's SandboxEndedError for a swept sandbox, as the P3-5 live check saw it").toMatchObject({ ok: false, refusal: "expired" });
    const hanging = fakeExec(async (_id, _command, _owner, signal) =>
      (async function* () {
        await new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new Error("aborted"))));
        yield { type: "exit", exit_code: 0 };
      })(),
    );
    expect(await createLens(hanging, { clock, script: () => script, limits: { wallMs: 50 } }).diff(slot)).toMatchObject({ ok: false, refusal: "timeout" });
  });

  test("a path with .. or a leading slash is not a WorkspacePath, and the command quotes the path as one argument", () => {
    for (const path of ["../x", "/etc/passwd", "a/../../b", "a\0b", "", "a//b"]) expect(WorkspacePath.safeParse(path).success, path).toBe(false);
    const command = inspectorCommand(script, { sandboxId, workspace: "/workspace/x", base: "a".repeat(40) }, { verb: "file", rev: "work", path: WorkspacePath.parse("it's $(rm -rf ~).txt") }, LENS_LIMITS);
    const argument = /^node --input-type=module - ('(?:[^']|'\\'')*') <</.exec(command)?.[1] ?? "";
    expect(spawnSync("bash", ["-c", `printf %s ${argument}`]).stdout.toString()).toContain(`"path":"it's $(rm -rf ~).txt"`);
  });
});

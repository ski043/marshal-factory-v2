import { spawnSync } from "node:child_process";
import { chmodSync, chownSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { type ChangeLimits, ChangeSetRefused } from "../protocol";
import type { AgentUser } from "./shell";

type Mode = "100644" | "100755" | "120000";
const GITLINK_MODE = "160000";
export type ChangedFile = { path: string; mode: Mode; contentBase64: string } | { path: string; deleted: true };
export interface ChangeSet {
  baseSha: string;
  files: ChangedFile[];
  truncated: boolean;
  /** Written files with more conflict marker lines than the base holds. */
  markers: string[];
}

type Git = (args: string[], opts?: { env?: Record<string, string>; input?: Buffer; maxBuffer?: number }) => Buffer;

const HARDENED = ["-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", "-c", "core.hooksPath=/dev/null", "-c", "safe.directory=*"];
const GIT_TIMEOUT_MS = 120_000;

class GitFailed extends Error {
  override readonly name = "GitFailed";
  constructor(
    command: string,
    readonly status: number | null,
    stderr: string,
  ) {
    super(`git ${command} exited ${status}: ${stderr}`);
  }
}

function gitAsAgent(cwd: string, user: AgentUser | null): Git {
  return (args, { env = {}, input, maxBuffer = 16 * 1024 * 1024 } = {}) => {
    const result = spawnSync("git", [...HARDENED, ...args], {
      cwd,
      input,
      maxBuffer,
      timeout: GIT_TIMEOUT_MS,
      killSignal: "SIGKILL",
      env: {
        PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
        HOME: "/nonexistent",
        LANG: "C.UTF-8",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_ATTR_NOSYSTEM: "1",
        GIT_NO_REPLACE_OBJECTS: "1",
        GIT_OPTIONAL_LOCKS: "0",
        GIT_TERMINAL_PROMPT: "0",
        ...env,
      },
      ...(user ? { uid: user.uid, gid: user.gid } : {}),
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new GitFailed(args[0] ?? "", result.status, result.stderr.toString().slice(-2_000));
    return result.stdout;
  };
}

function rootOwnedRepo(workspace: string, user: AgentUser | null) {
  const dir = mkdtempSync(`${tmpdir()}/factory-changes-`);
  mkdirSync(`${dir}/refs`);
  mkdirSync(`${dir}/index.d`, { mode: 0o700 });
  writeFileSync(`${dir}/HEAD`, "ref: refs/heads/factory\n", { mode: 0o644 });
  writeFileSync(`${dir}/config`, "[core]\n\trepositoryformatversion = 0\n\tbare = false\n", { mode: 0o644 });
  chmodSync(dir, 0o755);
  if (user) chownSync(`${dir}/index.d`, user.uid, user.gid);
  const env = { GIT_DIR: dir, GIT_WORK_TREE: workspace, GIT_OBJECT_DIRECTORY: `${workspace}/.git/objects`, GIT_INDEX_FILE: `${dir}/index.d/index` };
  return { env, dispose: () => rmSync(dir, { recursive: true, force: true }) };
}

type Entry = { path: string; status: string; mode: string; sha: string; baseSha: string };

function parseRaw(raw: Buffer): Entry[] {
  const fields = raw.toString("utf8").split("\0");
  const entries: Entry[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [, mode = "", baseSha = "", sha = "", status = ""] = (fields[i] ?? "").split(" ");
    entries.push({ path: fields[i + 1] ?? "", status: status.charAt(0), mode, sha, baseSha });
  }
  return entries;
}

function readBlobs(git: Git, shas: string[], maxBuffer: number): Buffer[] {
  const out = git(["cat-file", "--batch"], { input: Buffer.from(`${shas.join("\n")}\n`), maxBuffer });
  const blobs: Buffer[] = [];
  let at = 0;
  for (const sha of shas) {
    const newline = out.indexOf(0x0a, at);
    const [got, type, size] = out.subarray(at, newline).toString().split(" ");
    if (got !== sha || type !== "blob") throw new Error(`git cat-file returned ${got} ${type} for ${sha}`);
    const start = newline + 1;
    blobs.push(out.subarray(start, start + Number(size)));
    at = start + Number(size) + 1;
  }
  return blobs;
}

export function collectChanges(workspace: string, user: AgentUser | null, baseSha: string, limits: ChangeLimits): ChangeSet {
  const repo = rootOwnedRepo(workspace, user);
  const run = gitAsAgent(workspace, user);
  const git: Git = (args, opts = {}) => run(args, { ...opts, env: { ...repo.env, ...opts.env } });
  try {
    return collect(git, baseSha, limits);
  } finally {
    repo.dispose();
  }
}

export function containsBase(workspace: string, user: AgentUser | null, baseSha: string): boolean {
  try {
    gitAsAgent(workspace, user)(["merge-base", "--is-ancestor", baseSha, "HEAD"]);
    return true;
  } catch (error) {
    if (error instanceof GitFailed && error.status === 1) return false;
    throw error;
  }
}

function collect(git: Git, baseSha: string, limits: ChangeLimits): ChangeSet {
  git(["read-tree", baseSha]);
  git(["add", "-A"]);
  const entries = parseRaw(git(["diff-index", "--cached", "--raw", "-z", "--no-renames", "--no-abbrev", baseSha]));
  const submodules = entries.filter((entry) => entry.mode === GITLINK_MODE).map((entry) => entry.path);
  if (submodules.length > 0) throw new ChangeSetRefused(`the change set holds submodule entries, which the factory can't push: ${submodules.slice(0, 20).join(", ")}`);
  const truncated: ChangeSet = { baseSha, files: [], truncated: true, markers: [] };
  if (entries.length > limits.maxFiles) return truncated;

  const written = entries.filter((entry) => entry.status !== "D");
  if (written.length === 0) return { baseSha, files: entries.map((entry) => ({ path: entry.path, deleted: true })), truncated: false, markers: [] };
  const sizes = git(["cat-file", "--batch-check=%(objectsize)"], { input: Buffer.from(`${written.map((entry) => entry.sha).join("\n")}\n`) })
    .toString()
    .trim()
    .split("\n")
    .filter(Boolean)
    .map(Number);
  const total = sizes.reduce((sum, size) => sum + size, 0);
  if (sizes.some((size) => size > limits.maxFileBytes) || total > limits.maxBytes) return truncated;

  const blobs = readBlobs(
    git,
    written.map((entry) => entry.sha),
    total + written.length * 64 + 1024,
  );
  const content = new Map(written.map((entry, i) => [entry.path, blobs[i]!]));
  const files = entries
    .map((entry): ChangedFile => (entry.status === "D" ? { path: entry.path, deleted: true } : { path: entry.path, mode: entry.mode as Mode, contentBase64: content.get(entry.path)!.toString("base64") }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { baseSha, files, truncated: false, markers: markedPaths(git, written, content, limits) };
}

/** A lone ======= is not counted: Markdown and RST underline headings with it. */
const CONFLICT_MARKER = /^(?:<{7}|>{7}) /;
const markerLines = (bytes: Buffer) => bytes.toString("latin1").split("\n").filter((line) => CONFLICT_MARKER.test(line));

/** A marker line the base already holds, such as a fixture on main, is no unresolved conflict of this change. */
function markedPaths(git: Git, written: Entry[], content: ReadonlyMap<string, Buffer>, limits: ChangeLimits): string[] {
  const suspects = written.filter((entry) => markerLines(content.get(entry.path)!).length > 0);
  const onBase = suspects.filter((entry) => !/^0+$/.test(entry.baseSha));
  const before = new Map<string, Buffer>();
  if (onBase.length > 0) {
    const blobs = readBlobs(git, onBase.map((entry) => entry.baseSha), onBase.length * (limits.maxFileBytes + 64) * 4);
    onBase.forEach((entry, i) => before.set(entry.path, blobs[i]!));
  }
  return suspects
    .filter((entry) => {
      const left = new Map<string, number>();
      for (const line of markerLines(before.get(entry.path) ?? Buffer.alloc(0))) left.set(line, (left.get(line) ?? 0) + 1);
      return markerLines(content.get(entry.path)!).some((line) => {
        const n = left.get(line) ?? 0;
        left.set(line, n - 1);
        return n <= 0;
      });
    })
    .map((entry) => entry.path);
}

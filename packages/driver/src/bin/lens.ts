import { spawnSync } from "node:child_process";
import { chmodSync, chownSync, closeSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readlinkSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import type { AgentUser } from "./shell";

export interface InspectLimits {
  files: number;
  diffBytes: number;
  fileDiffBytes: number;
  fileBytes: number;
  treeEntries: number;
}

export type Rev = "work" | "base";
export type InspectRequest =
  | { verb: "diff"; workspace: string; base: string; limits: InspectLimits }
  | { verb: "tree"; workspace: string; base: string; rev: Rev; limits: InspectLimits }
  | { verb: "file"; workspace: string; base: string; rev: Rev; path: string; limits: InspectLimits };

export type Change = "added" | "modified" | "deleted";
export type InspectRefusal = "not_found" | "not_a_file" | "binary" | "outside_workspace";
export interface Timings {
  readTreeMs: number;
  hashMs: number;
  queryMs: number;
}
export type InspectReply = { ok: true; value: unknown; timings: Timings } | { ok: false; refusal: InspectRefusal; detail: string };

const HARDENED = ["-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", "-c", "core.hooksPath=/dev/null", "-c", "safe.directory=*", "-c", "core.quotePath=false"];
const GIT_TIMEOUT_MS = 60_000;
const BINARY_PROBE = 8_000;
const GITLINK = "160000";
const LINK = "120000";

class Refused extends Error {
  constructor(
    readonly refusal: InspectRefusal,
    detail: string,
  ) {
    super(detail);
  }
}

type Git = (args: string[], opts?: { stdout?: number; maxBuffer?: number; input?: string | Buffer }) => Buffer;

/**
 * A root-owned GIT_DIR the agent cannot plant a config or a hook in, a throwaway index, and a throwaway object directory
 * with the workspace's objects as an alternate: git reads the agent's objects and writes its own here, never in `.git`.
 */
function scratchRepo(workspace: string, user: AgentUser | null) {
  const dir = mkdtempSync(`${tmpdir()}/factory-lens-`);
  chmodSync(dir, 0o755);
  mkdirSync(`${dir}/refs`);
  mkdirSync(`${dir}/work`, { mode: 0o700 });
  mkdirSync(`${dir}/work/objects`, { mode: 0o700 });
  writeFileSync(`${dir}/HEAD`, "ref: refs/heads/lens\n", { mode: 0o644 });
  writeFileSync(`${dir}/config`, "[core]\n\trepositoryformatversion = 0\n\tbare = false\n", { mode: 0o644 });
  if (user) {
    chownSync(`${dir}/work`, user.uid, user.gid);
    chownSync(`${dir}/work/objects`, user.uid, user.gid);
  }
  const env = {
    GIT_DIR: dir,
    GIT_WORK_TREE: workspace,
    GIT_INDEX_FILE: `${dir}/work/index`,
    GIT_OBJECT_DIRECTORY: `${dir}/work/objects`,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: `${workspace}/.git/objects`,
  };
  return { dir, env, dispose: () => rmSync(dir, { recursive: true, force: true }) };
}

function gitIn(workspace: string, user: AgentUser | null, repoEnv: Record<string, string>): Git {
  return (args, { stdout, maxBuffer = 64 * 1024 * 1024, input } = {}) => {
    const result = spawnSync("git", [...HARDENED, ...args], {
      cwd: workspace,
      input,
      maxBuffer,
      timeout: GIT_TIMEOUT_MS,
      killSignal: "SIGKILL",
      stdio: ["pipe", stdout ?? "pipe", "pipe"],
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
        GIT_NO_LAZY_FETCH: "1",
        GIT_LITERAL_PATHSPECS: "1",
        ...repoEnv,
      },
      ...(user ? { uid: user.uid, gid: user.gid } : {}),
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`git ${args[0]} exited ${result.status}: ${result.stderr.toString().slice(-2_000)}`);
    return result.stdout ?? Buffer.alloc(0);
  };
}

interface Raw {
  path: string;
  status: Change;
  mode: string;
  baseMode: string;
}

const STATUS: Record<string, Change> = { A: "added", M: "modified", D: "deleted", T: "modified" };

function parseRaw(raw: Buffer): Raw[] {
  const fields = raw.toString("utf8").split("\0");
  const out: Raw[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [baseMode = "", mode = "", , , status = ""] = (fields[i] ?? "").slice(1).split(" ");
    const change = STATUS[status.charAt(0)];
    if (change) out.push({ path: fields[i + 1] ?? "", status: change, mode, baseMode });
  }
  return out;
}

interface Staged {
  /** Every change, tracked and untracked, sorted by path as git sorts it. */
  changes: Raw[];
  untracked: ReadonlySet<string>;
}

const byPath = (a: { path: string }, b: { path: string }) => (Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));

/**
 * The base tree as the index, then `git diff` against the work tree: git hashes the work tree in memory and writes no
 * object. Untracked files are listed and read, never added. Adding writes objects (`add -A` every blob it hashes,
 * `add -N` the empty blob), and for an object the agent's repository already holds git freshens the agent's loose file
 * or pack (a utime), so the agent's `.git` would change on every read.
 */
function stage(git: Git, base: string, timings: Timings): Staged {
  let t = Date.now();
  git(["read-tree", base]);
  const untracked = git(["ls-files", "-z", "--others", "--exclude-standard"]).toString("utf8").split("\0").filter(Boolean);
  timings.readTreeMs = Date.now() - t;
  t = Date.now();
  const tracked = parseRaw(git(["diff", "--raw", "-z", "--no-renames", "--no-abbrev"])).filter((entry) => entry.mode !== GITLINK && entry.baseMode !== GITLINK);
  timings.hashMs = Date.now() - t;
  const added = untracked.map((path): Raw => ({ path, status: "added", mode: "", baseMode: "000000" }));
  return { changes: [...tracked, ...added].sort(byPath), untracked: new Set(untracked) };
}

function readHead(path: string, max: number): { bytes: Buffer; size: number } {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const bytes = Buffer.alloc(Math.min(size, max));
    let at = 0;
    while (at < bytes.length) {
      const n = readSync(fd, bytes, at, bytes.length - at, at);
      if (n === 0) break;
      at += n;
    }
    return { bytes: bytes.subarray(0, at), size };
  } finally {
    closeSync(fd);
  }
}

interface Hunk {
  header: string;
  lines: { kind: "add" | "del" | "ctx"; text: string }[];
}
interface FileDiff {
  hunks: Hunk[];
  binary: boolean;
  additions: number;
  deletions: number;
  cut: boolean;
}

/** Shared by every file of one diff, so the whole view stays under diffBytes. */
class Budget {
  private used = 0;
  cut = false;
  constructor(private readonly max: number) {}
  take(bytes: number): boolean {
    this.used += bytes;
    if (this.used > this.max) this.cut = true;
    return !this.cut;
  }
}

function hunksOf(block: string, max: number, budget: Budget): FileDiff {
  const out: FileDiff = { hunks: [], binary: false, additions: 0, deletions: 0, cut: false };
  let bytes = 0;
  for (const line of block.split("\n")) {
    if (line.startsWith("Binary files ") || line === "GIT binary patch") out.binary = true;
    if (line.startsWith("@@")) {
      out.hunks.push({ header: line, lines: [] });
      continue;
    }
    const hunk = out.hunks.at(-1);
    if (!hunk) continue;
    const kind = line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : line.startsWith(" ") ? "ctx" : null;
    if (!kind) continue;
    if (kind === "add") out.additions++;
    if (kind === "del") out.deletions++;
    bytes += line.length + 1;
    if (bytes > max) out.cut = true;
    if (!out.cut && budget.take(line.length + 1)) hunk.lines.push({ kind, text: line.slice(1) });
  }
  if (out.binary) out.hunks = [];
  return out;
}

/** What `git diff` shows for a new file, built from the file itself so nothing is added to an index. Lines are counted up to `countBytes`. */
function untrackedDiff(workspace: string, path: string, max: number, countBytes: number, user: AgentUser | null, budget: Budget): FileDiff {
  const full = `${workspace}/${path}`;
  const bytes = lstatSync(full).isSymbolicLink() ? Buffer.from(readlinkSync(full)) : readAsAgent(full, Math.max(max, countBytes) + 1, user);
  if (bytes.subarray(0, BINARY_PROBE).includes(0)) return { hunks: [], binary: true, additions: 0, deletions: 0, cut: false };
  const text = bytes.toString("utf8");
  const lines = text === "" ? [] : (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
  const cut = bytes.length > max;
  if (lines.length === 0) return { hunks: [], binary: false, additions: 0, deletions: 0, cut };
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    used += line.length + 2;
    if (used > max || !budget.take(line.length + 2)) break;
    kept.push(line);
  }
  const header = `@@ -0,0 +1${lines.length === 1 ? "" : `,${lines.length}`} @@`;
  return { hunks: [{ header, lines: kept.map((line) => ({ kind: "add", text: line })) }], binary: false, additions: lines.length, deletions: 0, cut };
}

function diff(git: Git, scratch: string, req: Extract<InspectRequest, { verb: "diff" }>, user: AgentUser | null, timings: Timings) {
  const { changes, untracked } = stage(git, req.base, timings);
  const t = Date.now();
  const shown = changes.slice(0, req.limits.files);
  const tracked = shown.filter((entry) => !untracked.has(entry.path));
  const budget = new Budget(req.limits.diffBytes);
  const blocks = new Map<string, string>();
  if (tracked.length > 0) {
    const patchPath = `${scratch}/work/patch`;
    const fd = openSync(patchPath, "w", 0o600);
    try {
      git(["diff", "-p", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--full-index", "--", ...tracked.map((entry) => entry.path)], { stdout: fd });
    } finally {
      closeSync(fd);
    }
    const { bytes, size } = readHead(patchPath, req.limits.diffBytes);
    if (size > req.limits.diffBytes) budget.cut = true;
    bytes
      .toString("utf8")
      .split(/^diff --git /m)
      .slice(1)
      .forEach((block, i) => blocks.set(tracked[i]!.path, block));
  }
  const files = shown.map((entry) => {
    const block = blocks.get(entry.path);
    const parsed = untracked.has(entry.path)
      ? untrackedDiff(req.workspace, entry.path, req.limits.fileDiffBytes, req.limits.fileBytes, user, budget)
      : block === undefined
        ? ((budget.cut = true), { hunks: [], binary: false, additions: 0, deletions: 0, cut: true })
        : hunksOf(block, req.limits.fileDiffBytes, budget);
    if (parsed.cut) budget.cut = true;
    return { path: entry.path, status: entry.status, binary: parsed.binary, additions: parsed.additions, deletions: parsed.deletions, hunks: parsed.hunks };
  });
  timings.queryMs = Date.now() - t;
  return { base: req.base, files, omitted: changes.length - shown.length, truncated: budget.cut };
}

function sizes(git: Git, shas: string[]): number[] {
  if (shas.length === 0) return [];
  return git(["cat-file", "--batch-check=%(objectsize)"], { input: `${shas.join("\n")}\n` })
    .toString()
    .split("\n")
    .filter(Boolean)
    .map(Number);
}

function lstatOf(path: string) {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

function tree(git: Git, workspace: string, req: Extract<InspectRequest, { verb: "tree" }>, timings: Timings) {
  const staged = stage(git, req.base, timings);
  const changes = new Map(staged.changes.map((entry) => [entry.path, entry.status]));
  const t = Date.now();
  const listing = req.rev === "work" ? git(["ls-files", "-s", "-z"]) : git(["ls-tree", "-r", "-z", req.base]);
  const rows: { path: string; mode: string; sha: string }[] = [];
  for (const record of listing.toString("utf8").split("\0")) {
    if (!record) continue;
    const tab = record.indexOf("\t");
    const [mode = "", second = "", third = ""] = record.slice(0, tab).split(" ");
    if (mode === GITLINK) continue;
    rows.push({ path: record.slice(tab + 1), mode, sha: req.rev === "work" ? second : third });
  }
  if (req.rev === "work") {
    for (const path of staged.untracked) rows.push({ path, mode: "", sha: "" });
    rows.sort(byPath);
  }
  const shown = rows.slice(0, req.limits.treeEntries);
  const entries =
    req.rev === "work"
      ? shown.map((row) => {
          const stat = changes.get(row.path) === "deleted" ? null : lstatOf(`${workspace}/${row.path}`);
          return { path: row.path, kind: stat?.isSymbolicLink() ? "link" : "file", size: stat?.size ?? null, changed: changes.get(row.path) ?? null };
        })
      : (() => {
          const sized = sizes(git, shown.map((row) => row.sha));
          return shown.map((row, i) => ({ path: row.path, kind: row.mode === LINK ? "link" : "file", size: sized[i] ?? null, changed: changes.get(row.path) ?? null }));
        })();
  timings.queryMs = Date.now() - t;
  return { rev: req.rev, entries, truncated: rows.length > shown.length };
}

function textOf(bytes: Buffer, path: string): string {
  if (bytes.subarray(0, BINARY_PROBE).includes(0)) throw new Refused("binary", `${path} holds a NUL byte in its first ${BINARY_PROBE} bytes`);
  return bytes.toString("utf8");
}

/** As the agent uid, so a symlink the confinement missed reads only what the agent could read. */
function readAsAgent(path: string, max: number, user: AgentUser | null): Buffer {
  const result = spawnSync("head", ["-c", String(max), "--", path], { maxBuffer: max + 1024, timeout: GIT_TIMEOUT_MS, ...(user ? { uid: user.uid, gid: user.gid } : {}) });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Refused("not_found", `${path} could not be read: ${result.stderr.toString().slice(-500)}`);
  return result.stdout;
}

function workFile(req: Extract<InspectRequest, { verb: "file" }>, user: AgentUser | null) {
  const root = realpathSync(req.workspace);
  const joined = `${root}/${req.path}`;
  try {
    lstatSync(joined);
  } catch {
    throw new Refused("not_found", `${req.path} is not in the working tree`);
  }
  let real: string;
  try {
    real = realpathSync(joined);
  } catch {
    throw new Refused("not_found", `${req.path} points at nothing`);
  }
  if (!real.startsWith(`${root}/`)) throw new Refused("outside_workspace", `${req.path} resolves outside the workspace`);
  const stat = statSync(real);
  if (!stat.isFile()) throw new Refused("not_a_file", `${req.path} is not a regular file`);
  const bytes = readAsAgent(real, req.limits.fileBytes, user);
  return { path: req.path, rev: "work", size: stat.size, text: textOf(bytes, req.path), truncated: stat.size > bytes.length };
}

function baseFile(git: Git, req: Extract<InspectRequest, { verb: "file" }>) {
  const [record] = git(["ls-tree", "-z", req.base, "--", req.path])
    .toString("utf8")
    .split("\0")
    .filter(Boolean);
  if (!record) throw new Refused("not_found", `${req.path} is not in the base tree`);
  const [mode = "", type = "", sha = ""] = record.slice(0, record.indexOf("\t")).split(" ");
  if (type !== "blob" || mode === GITLINK) throw new Refused("not_a_file", `${req.path} is a ${type} in the base tree`);
  const [size = 0] = sizes(git, [sha]);
  const bytes = git(["cat-file", "blob", sha], { maxBuffer: size + 1024 }).subarray(0, req.limits.fileBytes);
  return { path: req.path, rev: "base", size, text: textOf(bytes, req.path), truncated: size > bytes.length };
}

export function inspect(req: InspectRequest, user: AgentUser | null): InspectReply {
  const timings: Timings = { readTreeMs: 0, hashMs: 0, queryMs: 0 };
  if (req.verb === "file" && (req.path.split("/").includes("..") || req.path.startsWith("/") || req.path.includes("\0"))) {
    return { ok: false, refusal: "outside_workspace", detail: "the path must be relative and inside the workspace" };
  }
  const repo = scratchRepo(req.workspace, user);
  const git = gitIn(req.workspace, user, repo.env);
  try {
    switch (req.verb) {
      case "diff":
        return { ok: true, value: diff(git, repo.dir, req, user, timings), timings };
      case "tree":
        return { ok: true, value: tree(git, req.workspace, req, timings), timings };
      case "file": {
        const t = Date.now();
        const value = req.rev === "work" ? workFile(req, user) : baseFile(git, req);
        timings.queryMs = Date.now() - t;
        return { ok: true, value, timings };
      }
    }
  } catch (error) {
    if (error instanceof Refused) return { ok: false, refusal: error.refusal, detail: error.message };
    throw error;
  } finally {
    repo.dispose();
  }
}

function lookupUser(name: string): AgentUser {
  const line = readFileSync("/etc/passwd", "utf8")
    .split("\n")
    .find((entry) => entry.startsWith(`${name}:`));
  const [, , uid, gid, , home] = line?.split(":") ?? [];
  if (!uid || !gid || !home) throw new Error(`user ${name} is not in /etc/passwd`);
  return { name, uid: Number(uid), gid: Number(gid), home };
}

/** Production runs as root with the agent user `runner`. Tests set FACTORY_AGENT_USER="" to run as themselves. */
export function agentOf(env: NodeJS.ProcessEnv): AgentUser | null {
  const name = env.FACTORY_AGENT_USER ?? "runner";
  return name === "" ? null : lookupUser(name);
}

/** ASCII only, so no transport's decoding and no chunk boundary can split a character. */
const asciiJson = (value: unknown) => JSON.stringify(value).replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

export function lensMain(argv: readonly string[], env: NodeJS.ProcessEnv): string {
  const req = JSON.parse(argv[0] ?? "") as InspectRequest;
  return asciiJson(inspect(req, agentOf(env)));
}

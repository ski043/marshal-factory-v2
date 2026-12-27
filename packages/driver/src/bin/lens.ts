import { spawnSync } from "node:child_process";
import { chmodSync, chownSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { asUser, readAsAgent, searchPath } from "./as-agent";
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
export interface Notice {
  reason: "type_changed" | "not_a_file" | "unreadable" | "cut";
  detail: string;
}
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

class GitFailed extends Error {}

interface GitOptions {
  maxBuffer?: number;
  input?: string;
  literalPathspecs?: boolean;
}
interface Git {
  (args: string[], opts?: GitOptions): Buffer;
  capped(args: string[], max: number): { bytes: Buffer; cut: boolean };
}

const STALE_LENS_MS = 60_000;

function grant(path: string, mode: number) {
  chmodSync(path, mode);
}

/** A failed dispose leaves the scratch dir behind. The next read removes ones old enough not to belong to a live inspect. */
function sweepStaleLensDirs(now = Date.now()) {
  const root = tmpdir();
  let names: string[] = [];
  try {
    names = readdirSync(root);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith("factory-lens-")) continue;
    const path = `${root}/${name}`;
    try {
      if (now - statSync(path).mtimeMs < STALE_LENS_MS) continue;
      rmSync(path, { recursive: true, force: true });
    } catch {
      // Another read may still hold this directory.
    }
  }
}

function scratchRepo(workspace: string, user: AgentUser | null) {
  sweepStaleLensDirs();
  const dir = mkdtempSync(`${tmpdir()}/factory-lens-`);
  mkdirSync(`${dir}/refs`);
  grant(`${dir}/refs`, 0o755);
  mkdirSync(`${dir}/objects`);
  grant(`${dir}/objects`, 0o755);
  writeFileSync(`${dir}/HEAD`, "ref: refs/heads/lens\n", { mode: 0o644 });
  grant(`${dir}/HEAD`, 0o644);
  writeFileSync(`${dir}/config`, "[core]\n\trepositoryformatversion = 0\n\tbare = false\n", { mode: 0o644 });
  grant(`${dir}/config`, 0o644);
  const index = `${dir}/index.d`;
  mkdirSync(index);
  grant(index, 0o700);
  if (user) chownSync(index, user.uid, user.gid);
  grant(dir, 0o711);
  const env = { GIT_DIR: dir, GIT_WORK_TREE: workspace, GIT_INDEX_FILE: `${index}/index`, GIT_OBJECT_DIRECTORY: `${dir}/objects`, GIT_ALTERNATE_OBJECT_DIRECTORIES: `${workspace}/.git/objects` };
  const dispose = () => {
    for (let attempt = 0; attempt < 5; attempt++) {
      if (user) spawnSync("rm", ["-rf", "--", index], { env: { PATH: searchPath() }, timeout: GIT_TIMEOUT_MS, killSignal: "SIGKILL", stdio: "ignore", ...asUser(user) });
      try {
        rmdirSync(index);
        break;
      } catch {
        // The agent can refill index.d between the empty and the rmdir.
      }
    }
    rmSync(dir, { recursive: true, force: true });
  };
  return { env, dispose };
}

function gitIn(workspace: string, user: AgentUser | null, repoEnv: Record<string, string>): Git {
  const run = (args: string[], { maxBuffer = 64 * 1024 * 1024, input, literalPathspecs = true }: GitOptions = {}) =>
    spawnSync("git", [...HARDENED, ...args], {
      cwd: workspace,
      input,
      maxBuffer,
      timeout: GIT_TIMEOUT_MS,
      killSignal: "SIGKILL",
      env: {
        PATH: searchPath(),
        HOME: "/nonexistent",
        LANG: "C.UTF-8",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_ATTR_NOSYSTEM: "1",
        GIT_NO_REPLACE_OBJECTS: "1",
        GIT_OPTIONAL_LOCKS: "0",
        GIT_TERMINAL_PROMPT: "0",
        GIT_NO_LAZY_FETCH: "1",
        ...(literalPathspecs ? { GIT_LITERAL_PATHSPECS: "1" } : {}),
        ...repoEnv,
      },
      ...asUser(user),
    });
  const failed = (args: string[], result: ReturnType<typeof run>) => new GitFailed(`git ${args[0]} exited ${result.status}: ${result.stderr.toString().slice(-2_000)}`);
  const git: Git = Object.assign(
    (args: string[], opts?: GitOptions) => {
      const result = run(args, opts);
      if (result.error) throw result.error;
      if (result.status !== 0) throw failed(args, result);
      return result.stdout;
    },
    {
      capped: (args: string[], max: number) => {
        const result = run(args, { maxBuffer: max });
        if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOBUFS") return { bytes: result.stdout.subarray(0, max), cut: true };
        if (result.error) throw result.error;
        if (result.status !== 0) throw failed(args, result);
        return { bytes: result.stdout, cut: false };
      },
    },
  );
  return git;
}

interface Raw {
  path: string;
  status: Change;
  mode: string;
  baseMode: string;
  notice: Notice | null;
}

const STATUS: Record<string, Change> = { A: "added", M: "modified", D: "deleted", T: "modified" };

function parseRaw(raw: Buffer): Raw[] {
  const fields = raw.toString("utf8").split("\0");
  const out: Raw[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [baseMode = "", mode = "", , , status = ""] = (fields[i] ?? "").slice(1).split(" ");
    const change = STATUS[status.charAt(0)];
    const notice: Notice | null = status.startsWith("T") ? { reason: "type_changed", detail: mode === LINK ? "a file became a symlink" : "a symlink became a file" } : null;
    if (change) out.push({ path: fields[i + 1] ?? "", status: change, mode, baseMode, notice });
  }
  return out;
}

const UNHASHABLE_PROBE = `const fs = require("fs");
let input = "";
process.stdin.on("data", (d) => (input += d)).on("end", () => {
  for (const path of input.split("\\0")) {
    if (!path) continue;
    try {
      const stat = fs.lstatSync(path);
      if (stat.isFile()) fs.accessSync(path, fs.constants.R_OK);
      else if (!stat.isSymbolicLink() && !stat.isDirectory()) throw new Error("not a file");
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") process.stdout.write(path + "\\0");
    }
  }
});`;

/**
 * Tracked paths that git, as the agent uid, cannot hash: a file it cannot read, a path it cannot stat, or a FIFO or
 * socket in a file's place. A missing path is a deletion and a directory in a file's place is too, so neither is named.
 */
function unhashable(git: Git, workspace: string, user: AgentUser | null): string[] {
  const tracked = git(["ls-files", "-z"]);
  const result = spawnSync(process.execPath, ["-e", UNHASHABLE_PROBE], {
    cwd: workspace,
    input: tracked,
    env: { PATH: searchPath() },
    maxBuffer: tracked.length + 1,
    timeout: GIT_TIMEOUT_MS,
    killSignal: "SIGKILL",
    ...asUser(user),
  });
  if (result.error) throw result.error;
  return result.stdout.toString("utf8").split("\0").filter(Boolean);
}

/** `git diff` stops at the first tracked path it cannot hash, so a second try runs without the paths `unhashable` names. */
function skipping<T>(probe: () => string[], run: (skip: ReadonlySet<string>) => T): { value: T; skipped: ReadonlySet<string> } {
  try {
    return { value: run(new Set()), skipped: new Set() };
  } catch (error) {
    if (!(error instanceof GitFailed && error.message.includes("cannot hash"))) throw error;
  }
  const skipped = new Set(probe());
  return { value: run(skipped), skipped };
}

const UNREADABLE: Notice = { reason: "unreadable", detail: "the agent's user cannot read it as a file, so its change is unknown" };
const DIFF_RAW = ["diff", "--raw", "-z", "--no-renames", "--no-abbrev"];

function trackedChanges(git: Git, probe: () => string[]): Raw[] {
  const { value, skipped } = skipping(probe, (skip) =>
    parseRaw(skip.size === 0 ? git(DIFF_RAW) : git([...DIFF_RAW, "--", ".", ...[...skip].map((path) => `:(exclude,literal)${path}`)], { literalPathspecs: false })),
  );
  return [...value, ...[...skipped].map((path): Raw => ({ path, status: "modified", mode: "", baseMode: "", notice: UNREADABLE }))];
}

interface Staged {
  changes: Raw[];
  untracked: ReadonlySet<string>;
}

const byPath = (a: { path: string }, b: { path: string }) => (Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));

/**
 * Untracked files are read, never added: `git add` writes objects, and for an object the agent's repository already
 * holds git freshens the agent's loose file or pack (a utime), so the agent's `.git` would change on every read.
 */
function stage(git: Git, probe: () => string[], base: string, timings: Timings): Staged {
  let t = Date.now();
  git(["read-tree", base]);
  const untracked = git(["ls-files", "-z", "--others", "--exclude-standard"]).toString("utf8").split("\0").filter(Boolean);
  timings.readTreeMs = Date.now() - t;
  t = Date.now();
  const tracked = trackedChanges(git, probe).filter((entry) => entry.mode !== GITLINK && entry.baseMode !== GITLINK);
  timings.hashMs = Date.now() - t;
  const added = untracked.map((path): Raw => ({ path, status: "added", mode: "", baseMode: "000000", notice: null }));
  return { changes: [...tracked, ...added].sort(byPath), untracked: new Set(untracked) };
}

interface Hunk {
  header: string;
  lines: { kind: "add" | "del" | "ctx"; text: string }[];
}
type Cut = "file" | "total" | null;
interface FileDiff {
  hunks: Hunk[];
  binary: boolean;
  additions: number;
  deletions: number;
  cut: Cut;
  notices: Notice[];
}

const EMPTY: FileDiff = { hunks: [], binary: false, additions: 0, deletions: 0, cut: null, notices: [] };
const only = (notice: Notice): FileDiff => ({ ...EMPTY, notices: [notice] });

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

/** A type change prints two blocks for one path, one deleting the old entry and one adding the new. */
function hunksOf(blocks: readonly string[], max: number, budget: Budget): FileDiff {
  const out: FileDiff = { ...EMPTY, hunks: [], notices: [] };
  let bytes = 0;
  for (const block of blocks) {
    let hunk: Hunk | undefined;
    for (const line of block.split("\n")) {
      if (line.startsWith("Binary files ") || line === "GIT binary patch") out.binary = true;
      if (line.startsWith("@@")) {
        hunk = { header: line, lines: [] };
        out.hunks.push(hunk);
        continue;
      }
      if (!hunk) continue;
      const kind = line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : line.startsWith(" ") ? "ctx" : null;
      if (!kind) continue;
      if (kind === "add") out.additions++;
      if (kind === "del") out.deletions++;
      bytes += line.length + 1;
      if (!out.cut && bytes > max) out.cut = "file";
      if (!out.cut && !budget.take(line.length + 1)) out.cut = "total";
      if (!out.cut) hunk.lines.push({ kind, text: line.slice(1) });
    }
  }
  if (out.binary) out.hunks = [];
  return out;
}

function untrackedBytes(full: string, max: number, user: AgentUser | null): Buffer | Notice {
  if (full.endsWith("/")) return { reason: "not_a_file", detail: "an untracked directory with its own git repository; its files are not listed" };
  try {
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) return Buffer.from(readlinkSync(full));
    if (!stat.isFile()) return { reason: "not_a_file", detail: "not a regular file or a symlink" };
    return readFileAsAgent(full, max, user);
  } catch (error) {
    return { reason: "unreadable", detail: error instanceof Error ? error.message.slice(-500) : String(error) };
  }
}

function untrackedDiff(workspace: string, path: string, max: number, countBytes: number, user: AgentUser | null, budget: Budget): FileDiff {
  const bytes = untrackedBytes(`${workspace}/${path}`, Math.max(max, countBytes) + 1, user);
  if (!Buffer.isBuffer(bytes)) return only(bytes);
  if (bytes.subarray(0, BINARY_PROBE).includes(0)) return { ...EMPTY, binary: true };
  const text = bytes.toString("utf8");
  const lines = text === "" ? [] : (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
  let cut: Cut = bytes.length > max ? "file" : null;
  if (lines.length === 0) return { ...EMPTY, cut };
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    used += Buffer.byteLength(line) + 1;
    if (used > max + (text.endsWith("\n") ? 0 : 1)) {
      cut = "file";
      break;
    }
    if (!budget.take(Buffer.byteLength(line) + 1)) {
      cut = "total";
      break;
    }
    kept.push(line);
  }
  const header = `@@ -0,0 +1${lines.length === 1 ? "" : `,${lines.length}`} @@`;
  return { ...EMPTY, hunks: [{ header, lines: kept.map((line) => ({ kind: "add", text: line })) }], additions: lines.length, cut };
}

const C_ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };

/** Reads the C-quoted string at the start of `text`, as git quotes a path with a quote, a backslash or a control character. */
function unquote(text: string): string | null {
  const bytes: number[] = [];
  for (let i = 1; i < text.length; i++) {
    const char = text[i]!;
    if (char === '"') return Buffer.from(bytes).toString("utf8");
    if (char !== "\\") {
      bytes.push(...Buffer.from(char));
      continue;
    }
    const octal = /^[0-7]{3}/.exec(text.slice(i + 1))?.[0];
    const escaped = C_ESCAPES[text[i + 1] ?? ""];
    if (octal) bytes.push(Number.parseInt(octal, 8));
    else if (escaped !== undefined) bytes.push(escaped);
    else return null;
    i += octal ? 3 : 1;
  }
  return null;
}

function headerPath(block: string): string | null {
  const line = block.slice(0, block.indexOf("\n"));
  if (line.startsWith('"')) {
    const side = unquote(line);
    return side?.startsWith("a/") ? side.slice(2) : null;
  }
  const path = line.slice(2, 2 + (line.length - 5) / 2);
  return line === `a/${path} b/${path}` ? path : null;
}

const kib = (bytes: number) => `${Math.round(bytes / 1_024)} KiB`;

interface Patch {
  blocks: ReadonlyMap<string, string[]>;
  cutShort: string | null;
  cut: boolean;
  skipped: ReadonlySet<string>;
}

const DIFF_PATCH = ["diff", "-p", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--full-index"];

function patchOf(git: Git, probe: () => string[], paths: readonly string[], max: number): Patch {
  const { value, skipped } = skipping(probe, (skip) => {
    const left = paths.filter((path) => !skip.has(path));
    return left.length === 0 ? { bytes: Buffer.alloc(0), cut: false } : git.capped([...DIFF_PATCH, "--", ...left], max);
  });
  const text = value.bytes.toString("utf8");
  const blocks = new Map<string, string[]>();
  let cutShort: string | null = null;
  for (const block of (value.cut ? text.slice(0, text.lastIndexOf("\n") + 1) : text).split(/^diff --git /m).slice(1)) {
    const path = headerPath(block);
    if (path === null) continue;
    blocks.set(path, [...(blocks.get(path) ?? []), block]);
    cutShort = value.cut ? path : null;
  }
  return { blocks, cutShort, cut: value.cut, skipped };
}

function trackedDiff(entry: Raw, patch: Patch, max: number, budget: Budget): FileDiff {
  if (entry.notice === UNREADABLE) return EMPTY;
  if (patch.skipped.has(entry.path)) return only(UNREADABLE);
  const blocks = patch.blocks.get(entry.path);
  if (blocks === undefined) return patch.cut ? { ...EMPTY, cut: "total" } : only({ reason: "unreadable", detail: "git printed no patch for it" });
  const parsed = hunksOf(blocks, max, budget);
  return entry.path === patch.cutShort ? { ...parsed, cut: parsed.cut ?? "total" } : parsed;
}

function diff(git: Git, probe: () => string[], req: Extract<InspectRequest, { verb: "diff" }>, user: AgentUser | null, timings: Timings) {
  const { changes, untracked } = stage(git, probe, req.base, timings);
  const t = Date.now();
  const { limits } = req;
  const shown = changes.slice(0, limits.files);
  const patch = patchOf(
    git,
    probe,
    shown.filter((entry) => !untracked.has(entry.path) && entry.notice !== UNREADABLE).map((entry) => entry.path),
    limits.diffBytes,
  );
  const budget = new Budget(limits.diffBytes);
  const cutNotice = (cut: "file" | "total"): Notice => ({
    reason: "cut",
    detail: cut === "file" ? `this file's diff passed ${kib(limits.fileDiffBytes)}; the rest is not shown` : `the whole diff passed ${kib(limits.diffBytes)}; the rest is not shown`,
  });
  let truncated = false;
  const files = shown.map((entry) => {
    const parsed = untracked.has(entry.path) ? untrackedDiff(req.workspace, entry.path, limits.fileDiffBytes, limits.fileBytes, user, budget) : trackedDiff(entry, patch, limits.fileDiffBytes, budget);
    if (parsed.cut) truncated = true;
    const notices = [...(entry.notice ? [entry.notice] : []), ...parsed.notices, ...(parsed.cut ? [cutNotice(parsed.cut)] : [])];
    return { path: entry.path, status: entry.status, binary: parsed.binary, additions: parsed.additions, deletions: parsed.deletions, hunks: parsed.hunks, notices };
  });
  timings.queryMs = Date.now() - t;
  return { base: req.base, files, omitted: changes.length - shown.length, truncated };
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

function tree(git: Git, probe: () => string[], req: Extract<InspectRequest, { verb: "tree" }>, timings: Timings) {
  const staged = stage(git, probe, req.base, timings);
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
          if (row.path.endsWith("/")) return { path: row.path, kind: "dir", size: null, changed: changes.get(row.path) ?? null };
          const stat = changes.get(row.path) === "deleted" ? null : lstatOf(`${req.workspace}/${row.path}`);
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

function readFileAsAgent(path: string, max: number, user: AgentUser | null): Buffer {
  const read = readAsAgent(path, max, user, GIT_TIMEOUT_MS);
  if (read.ok) return read.bytes;
  if (read.spawnError) throw read.spawnError;
  throw new Refused("not_found", `${path} could not be read: ${read.stderr.slice(-500)}`);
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
  const bytes = readFileAsAgent(real, req.limits.fileBytes, user);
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
  const probe = () => unhashable(git, req.workspace, user);
  try {
    switch (req.verb) {
      case "diff":
        return { ok: true, value: diff(git, probe, req, user, timings), timings };
      case "tree":
        return { ok: true, value: tree(git, probe, req, timings), timings };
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

export function agentOf(env: NodeJS.ProcessEnv): AgentUser | null {
  const name = env.FACTORY_AGENT_USER ?? "runner";
  return name === "" ? null : lookupUser(name);
}

const asciiJson = (value: unknown) => JSON.stringify(value).replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

export function lensMain(argv: readonly string[], env: NodeJS.ProcessEnv): string {
  const req = JSON.parse(argv[0] ?? "") as InspectRequest;
  return asciiJson(inspect(req, agentOf(env)));
}

import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import type { ChangeLimits } from "../protocol";
import type { AgentUser } from "./shell";

type Mode = "100644" | "100755" | "120000";
export type ChangedFile = { path: string; mode: Mode; contentBase64: string } | { path: string; deleted: true };
export interface ChangeSet {
  baseSha: string;
  files: ChangedFile[];
  truncated: boolean;
}

export type Git = (args: string[], opts?: { env?: Record<string, string>; input?: Buffer; maxBuffer?: number }) => Buffer;

const SAFE = ["-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", "-c", "safe.directory=*"];

/** Runs git as the agent user: the checkout is the agent's, so its config gets no more power than the agent has. */
export function gitIn(cwd: string, user: AgentUser | null): Git {
  return (args, { env = {}, input, maxBuffer = 16 * 1024 * 1024 } = {}) => {
    const result = spawnSync("git", [...SAFE, ...args], {
      cwd,
      input,
      maxBuffer,
      env: { ...process.env, GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0", ...(user ? { HOME: user.home, USER: user.name } : {}), ...env },
      ...(user ? { uid: user.uid, gid: user.gid } : {}),
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`git ${args[0]} exited ${result.status}: ${result.stderr.toString().slice(-2_000)}`);
    return result.stdout;
  };
}

type Entry = { path: string; status: string; mode: string; sha: string };

function parseRaw(raw: Buffer): Entry[] {
  const fields = raw.toString("utf8").split("\0");
  const entries: Entry[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [, mode = "", , sha = "", status = ""] = (fields[i] ?? "").split(" ");
    entries.push({ path: fields[i + 1] ?? "", status: status.charAt(0), mode, sha });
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

/**
 * The working tree against `baseSha`, as git would commit it with `git add -A`: ignored files
 * stay out. The agent's own index is untouched. Nested repositories (gitlinks) are skipped.
 */
export function collectChanges(git: Git, baseSha: string, limits: ChangeLimits): ChangeSet {
  const gitDir = git(["rev-parse", "--absolute-git-dir"]).toString().trim();
  const index = `${gitDir}/factory-changes-${process.pid}.index`;
  const env = { GIT_INDEX_FILE: index };
  let raw: Buffer;
  try {
    git(["read-tree", baseSha], { env });
    git(["add", "-A"], { env });
    raw = git(["diff-index", "--cached", "--raw", "-z", "--no-renames", "--no-abbrev", baseSha], { env });
  } finally {
    rmSync(index, { force: true });
  }
  const entries = parseRaw(raw).filter((entry) => entry.mode !== "160000");
  const truncated: ChangeSet = { baseSha, files: [], truncated: true };
  if (entries.length > limits.maxFiles) return truncated;

  const written = entries.filter((entry) => entry.status !== "D");
  if (written.length === 0) return { baseSha, files: entries.map((entry) => ({ path: entry.path, deleted: true })), truncated: false };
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
  return { baseSha, files, truncated: false };
}

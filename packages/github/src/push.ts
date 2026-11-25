// Adapted from render-examples/software-factory (MIT, © 2026 Render Services, Inc.), app/github/git-data.ts and app/changeset/index.ts@21ce196
import type { RepoFullName } from "@factory/core";
import { z } from "zod";
import { blobSha, type ChangedFile, type ChangeSet, changeSetDigest, gitHubPaths } from "./changes";
import { type Fetch, GitHubError, GitSha, gitHubCall, type RetryPolicy, repoPath } from "./http";

export const FactoryBranch = z
  .string()
  .regex(/^factory\/[A-Za-z0-9][A-Za-z0-9._-]{0,180}$/, "expected factory/<key>")
  .refine((branch) => !branch.includes("..") && !branch.endsWith(".") && !branch.endsWith(".lock"), "not a valid branch name");

export const DIGEST_TRAILER = "Factory-Changes";
const trailerOf = (message: string) => new RegExp(`\n\n${DIGEST_TRAILER}: ([0-9a-f]{64})\n?$`).exec(message)?.[1];

const Person = z.object({ name: z.string(), email: z.string() });
type Person = z.infer<typeof Person>;
const Commit = z.object({
  sha: GitSha,
  tree: z.object({ sha: GitSha }),
  parents: z.array(z.object({ sha: GitSha })),
  message: z.string(),
  author: Person,
  committer: Person,
  verification: z.object({ verified: z.boolean(), reason: z.string() }),
});
type Commit = z.infer<typeof Commit>;

const Ref = z.object({ ref: z.string(), object: z.object({ sha: GitSha, type: z.string() }) });
const Created = z.object({ sha: GitSha });
const Tree = z.object({ tree: z.array(z.object({ type: z.string(), sha: GitSha })) });

const BLOB_UPLOADS = 8;
/** Text files up to this size travel inside the tree request, so they cost no request of their own. */
const INLINE_MAX_BYTES = 128 * 1024;
const TREE_BATCH_BYTES = 4 * 1024 * 1024;
/** GitHub allows about 500 content-creating requests an hour; a push keeps well under it, retries included. */
export const MAX_BLOB_UPLOADS = 200;

/**
 * GitHub signs a commit an App makes through the API with no custom author, committer or signature,
 * with the App's bot as author and GitHub (`web-flow`) as committer. Nobody else can get a valid
 * signature for the bot's noreply address, so a verified commit by that address was made by this App.
 */
function madeByApp(commit: Commit, botLogin: string): boolean {
  const isBot = ({ name, email }: Person) => name === botLogin && /^\d+\+/.test(email) && email.slice(email.indexOf("+") + 1) === `${botLogin}@users.noreply.github.com`;
  const isGitHub = ({ name, email }: Person) => name === "GitHub" && email === "noreply@github.com";
  return commit.verification.verified && commit.verification.reason === "valid" && isBot(commit.author) && (isGitHub(commit.committer) || isBot(commit.committer));
}

export interface BranchHeads {
  /** The heads this attempt recorded: its `pr.pushing` and `pr.opened` shas. */
  owned: readonly string[];
  /** Records a new commit as the attempt's own before the branch moves to it. */
  record: (sha: string) => Promise<void>;
}

export interface Secret {
  name: string;
  value: string;
}

export interface PushInput {
  repo: RepoFullName;
  baseSha: string;
  branch: string;
  title: string;
  changes: ChangeSet;
  heads: BranchHeads;
  botLogin: () => Promise<string>;
  retry?: RetryPolicy;
}

export type PushRefusal = "empty" | "truncated" | "github_files" | "secret_in_changes" | "head_unknown";
export type Refused = { kind: "refused"; reason: PushRefusal; detail: string };
export type PushResult = { kind: "pushed"; headSha: string; commit: "created" | "unchanged" } | Refused;

const SECRET_MIN = 8;

/** Decided from the change set and the PR text alone, before any GitHub call. */
export function refusalOf(changes: ChangeSet, text: readonly string[], secrets: readonly Secret[]): Refused | null {
  if (changes.truncated) return { kind: "refused", reason: "truncated", detail: "the change set passed its limits, so pushing it would drop files" };
  if (changes.files.length === 0) return { kind: "refused", reason: "empty", detail: `nothing differs from ${changes.baseSha}` };
  const github = gitHubPaths(changes);
  if (github.length > 0) return { kind: "refused", reason: "github_files", detail: `Files under .github: ${github.join(", ")}` };
  const leaks = secretsIn(changes, text, secrets);
  if (leaks.length > 0) return { kind: "refused", reason: "secret_in_changes", detail: leaks.join("; ") };
  const uploads = changes.files.filter((file) => !("deleted" in file) && inlineText(file) === null).length;
  if (uploads > MAX_BLOB_UPLOADS) {
    return {
      kind: "refused",
      reason: "truncated",
      detail: `${uploads} files are binary, symlinks or larger than ${INLINE_MAX_BYTES / 1024} KiB, and one push uploads at most ${MAX_BLOB_UPLOADS} of them`,
    };
  }
  return null;
}

function secretsIn(changes: ChangeSet, text: readonly string[], secrets: readonly Secret[]): string[] {
  const leaks: string[] = [];
  for (const { name, value } of secrets) {
    if (value.length < SECRET_MIN) throw new Error(`secret ${name} is shorter than ${SECRET_MIN} characters, too short to scan for`);
    const bytes = Buffer.from(value);
    const where = [
      ...(text.some((t) => t.includes(value)) ? ["the PR title or body"] : []),
      ...changes.files.filter((file) => file.path.includes(value) || (!("deleted" in file) && Buffer.from(file.contentBase64, "base64").includes(bytes))).map((file) => file.path.replaceAll(value, `<${name}>`)),
    ];
    if (where.length > 0) leaks.push(`${name} appears in ${where.join(", ")}`);
  }
  return leaks;
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** The file as a string GitHub stores byte for byte, or null when it must go up as a blob. */
function inlineText(file: Extract<ChangedFile, { contentBase64: string }>): string | null {
  if (file.mode === "120000") return null;
  const bytes = Buffer.from(file.contentBase64, "base64");
  if (bytes.length > INLINE_MAX_BYTES || bytes.includes(0)) return null;
  try {
    const text = utf8.decode(bytes);
    return Buffer.from(text).equals(bytes) ? text : null;
  } catch {
    return null;
  }
}

type Call = <S extends z.ZodType>(method: "GET" | "POST" | "PATCH", path: string, schema: S, body?: unknown) => Promise<z.output<S>>;

export async function pushChanges(fetchFn: Fetch, token: string, input: PushInput): Promise<PushResult> {
  const { repo, branch, changes, heads } = input;

  const call: Call = (method, path, schema, body) =>
    gitHubCall(fetchFn, { method, path: `${repoPath(repo)}/git${path}`, authorization: `token ${token}`, body }, schema, input.retry);
  const ref = `heads/${branch.split("/").map(encodeURIComponent).join("/")}`;

  const known = new Set([input.baseSha, ...heads.owned]);
  const current = await readRef(call, ref, branch);
  const head = current ? await call("GET", `/commits/${current}`, Commit) : null;
  const ours = current === null || known.has(current);
  const unknown = { kind: "refused", reason: "head_unknown", detail: `refs/heads/${branch} points at ${current}, which this factory did not record` } as const;
  if (head && !ours && !(await adoptable(head, changes, known, input.botLogin))) return unknown;

  const base = await call("GET", `/commits/${input.baseSha}`, Commit);
  const tree = await buildTree(call, changes, base.tree.sha, head?.tree.sha ?? base.tree.sha);
  if (head && head.tree.sha === tree) return { kind: "pushed", headSha: head.sha, commit: "unchanged" };
  if (!ours) return unknown;

  const commit = await call("POST", "/commits", Created, {
    message: `${input.title}\n\n${DIGEST_TRAILER}: ${changeSetDigest(changes)}`,
    tree,
    parents: [current ?? input.baseSha],
  });
  await heads.record(commit.sha);
  if (current) await call("PATCH", `/refs/${ref}`, Ref, { sha: commit.sha, force: false });
  else await call("POST", "/refs", Ref, { ref: `refs/heads/${branch}`, sha: commit.sha });
  return { kind: "pushed", headSha: commit.sha, commit: "created" };
}

/**
 * A head no fact names is still the factory's when GitHub says this App made it for this very change
 * set on top of a head the attempt owns: a run that died between the ref write and its fact. The
 * caller also needs its tree to equal the one the set builds.
 */
async function adoptable(head: Commit, changes: ChangeSet, known: ReadonlySet<string>, botLogin: () => Promise<string>): Promise<boolean> {
  const parent = head.parents.length === 1 ? head.parents[0]?.sha : undefined;
  return trailerOf(head.message) === changeSetDigest(changes) && parent !== undefined && known.has(parent) && madeByApp(head, await botLogin());
}

async function readRef(call: Call, ref: string, branch: string) {
  try {
    const found = await call("GET", `/ref/${ref}`, Ref);
    if (found.ref !== `refs/heads/${branch}` || found.object.type !== "commit") throw new Error(`GitHub returned ${found.ref} (${found.object.type}) for refs/heads/${branch}`);
    return found.object.sha;
  } catch (error) {
    if (error instanceof GitHubError && error.status === 404) return null;
    throw error;
  }
}

type TreeEntry = { path: string; mode: string; type: "blob" } & ({ sha: string | null } | { content: string });

/**
 * Text files ride inside the tree requests, in batches chained through base_tree. Other files go up
 * as blobs, except those whose blob the branch's tree already holds, so a retry re-sends only what
 * GitHub lacks. The tree is the same whatever the batching, so its sha decides "unchanged".
 */
async function buildTree(call: Call, changes: ChangeSet, baseTree: string, knownTree: string): Promise<string> {
  const fixed: TreeEntry[] = [];
  const inline: (TreeEntry & { content: string })[] = [];
  const blobs: { path: string; mode: string; bytes: Buffer }[] = [];
  for (const file of changes.files) {
    if ("deleted" in file) fixed.push({ path: file.path, mode: "100644", type: "blob", sha: null });
    else {
      const content = inlineText(file);
      if (content === null) blobs.push({ path: file.path, mode: file.mode, bytes: Buffer.from(file.contentBase64, "base64") });
      else inline.push({ path: file.path, mode: file.mode, type: "blob", content });
    }
  }

  const present = blobs.length === 0 ? new Set<string>() : new Set((await call("GET", `/trees/${knownTree}?recursive=1`, Tree)).tree.filter((e) => e.type === "blob").map((e) => e.sha));
  const pending = [...blobs];
  const worker = async () => {
    for (let blob = pending.shift(); blob; blob = pending.shift()) {
      const expected = blobSha(blob.bytes);
      if (!present.has(expected)) {
        const { sha } = await call("POST", "/blobs", Created, { content: blob.bytes.toString("base64"), encoding: "base64" });
        if (sha !== expected) throw new Error(`GitHub stored blob ${sha}, expected ${expected}`);
      }
      fixed.push({ path: blob.path, mode: blob.mode, type: "blob", sha: expected });
    }
  };
  await Promise.all(Array.from({ length: BLOB_UPLOADS }, worker));

  const batches: TreeEntry[][] = [byPath(fixed)];
  let size = 0;
  for (const entry of byPath(inline)) {
    const last = batches.at(-1) ?? [];
    if (size + entry.content.length > TREE_BATCH_BYTES && last.length > 0) {
      batches.push([entry]);
      size = entry.content.length;
    } else {
      last.push(entry);
      size += entry.content.length;
    }
  }
  let tree = baseTree;
  for (const batch of batches.filter((b) => b.length > 0)) tree = (await call("POST", "/trees", Created, { base_tree: tree, tree: batch })).sha;
  return tree;
}

const byPath = <T extends { path: string }>(entries: T[]) => entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

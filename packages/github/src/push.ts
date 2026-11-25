// Adapted from render-examples/software-factory (MIT, © 2026 Render Services, Inc.), app/github/git-data.ts and app/changeset/index.ts@21ce196
import type { RepoFullName } from "@factory/core";
import { z } from "zod";
import { blobSha, type ChangeSet, changeSetDigest, workflowPaths } from "./changes";
import { type Fetch, GitHubError, GitSha, gitHubCall, repoPath } from "./http";

export const FactoryBranch = z
  .string()
  .regex(/^factory\/[A-Za-z0-9][A-Za-z0-9._-]{0,180}$/, "expected factory/<key>")
  .refine((branch) => !branch.includes("..") && !branch.endsWith(".") && !branch.endsWith(".lock"), "not a valid branch name");

export const DIGEST_TRAILER = "Factory-Changes";
const trailerOf = (message: string) => new RegExp(`^${DIGEST_TRAILER}: ([0-9a-f]{64})$`, "m").exec(message)?.[1];

const Person = z.object({ name: z.string(), email: z.string() });
type Person = z.infer<typeof Person>;
const Commit = z.object({
  sha: GitSha,
  tree: z.object({ sha: GitSha }),
  message: z.string(),
  author: Person,
  committer: Person,
  verification: z.object({ verified: z.boolean(), reason: z.string() }),
});
type Commit = z.infer<typeof Commit>;

const Ref = z.object({ ref: z.string(), object: z.object({ sha: GitSha, type: z.string() }) });
const Created = z.object({ sha: GitSha });

const BLOB_UPLOADS = 8;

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

export interface PushInput {
  repo: RepoFullName;
  baseSha: string;
  branch: string;
  title: string;
  changes: ChangeSet;
  ownedHeads: readonly string[];
  botLogin: () => Promise<string>;
}

export type PushRefusal = "empty" | "truncated" | "workflow_files" | "head_unknown";
export type Refused = { kind: "refused"; reason: PushRefusal; detail: string };
export type PushResult = { kind: "pushed"; headSha: string; commit: "created" | "unchanged" } | Refused;

export function refusalOf(changes: ChangeSet): Refused | null {
  if (changes.truncated) return { kind: "refused", reason: "truncated", detail: "the change set passed its limits, so pushing it would drop files" };
  if (changes.files.length === 0) return { kind: "refused", reason: "empty", detail: `nothing differs from ${changes.baseSha}` };
  const workflows = workflowPaths(changes);
  if (workflows.length > 0) {
    return { kind: "refused", reason: "workflow_files", detail: `Workflow files: ${workflows.join(", ")}` };
  }
  return null;
}

export async function pushChanges(fetchFn: Fetch, token: string, input: PushInput): Promise<PushResult> {
  const { repo, branch, changes } = input;

  const call = <S extends z.ZodType>(method: "GET" | "POST" | "PATCH", path: string, schema: S, body?: unknown) =>
    gitHubCall(fetchFn, { method, path: `${repoPath(repo)}/git${path}`, authorization: `token ${token}`, body }, schema);
  const heads = `heads/${branch.split("/").map(encodeURIComponent).join("/")}`;

  const digest = changeSetDigest(changes);
  const current = await readRef(call, heads, branch);
  const head = current ? await call("GET", `/commits/${current}`, Commit) : null;
  if (head && trailerOf(head.message) === digest && madeByApp(head, await input.botLogin())) return { kind: "pushed", headSha: head.sha, commit: "unchanged" };
  if (current && current !== input.baseSha && !input.ownedHeads.includes(current)) {
    return { kind: "refused", reason: "head_unknown", detail: `refs/heads/${branch} points at ${current}, which this factory did not record` };
  }

  const base = await call("GET", `/commits/${input.baseSha}`, Commit);
  const entries = await uploadBlobs(changes, async (content) => {
    const { sha } = await call("POST", "/blobs", Created, { content: content.toString("base64"), encoding: "base64" });
    if (sha !== blobSha(content)) throw new Error(`GitHub stored blob ${sha}, expected ${blobSha(content)}`);
    return sha;
  });
  const tree = await call("POST", "/trees", Created, { base_tree: base.tree.sha, tree: entries });
  if (head && head.tree.sha === tree.sha) return { kind: "pushed", headSha: head.sha, commit: "unchanged" };

  const commit = await call("POST", "/commits", Created, {
    message: `${input.title}\n\n${DIGEST_TRAILER}: ${digest}`,
    tree: tree.sha,
    parents: [current ?? input.baseSha],
  });
  if (current) await call("PATCH", `/refs/${heads}`, Ref, { sha: commit.sha, force: false });
  else await call("POST", "/refs", Ref, { ref: `refs/heads/${branch}`, sha: commit.sha });
  return { kind: "pushed", headSha: commit.sha, commit: "created" };
}

async function readRef(call: <S extends z.ZodType>(method: "GET", path: string, schema: S) => Promise<z.output<S>>, heads: string, branch: string) {
  try {
    const ref = await call("GET", `/ref/${heads}`, Ref);
    if (ref.ref !== `refs/heads/${branch}` || ref.object.type !== "commit") throw new Error(`GitHub returned ${ref.ref} (${ref.object.type}) for refs/heads/${branch}`);
    return ref.object.sha;
  } catch (error) {
    if (error instanceof GitHubError && error.status === 404) return null;
    throw error;
  }
}

type TreeEntry = { path: string; mode: string; type: "blob"; sha: string | null };

async function uploadBlobs(changes: ChangeSet, upload: (content: Buffer) => Promise<string>): Promise<TreeEntry[]> {
  const pending = [...changes.files];
  const entries: TreeEntry[] = [];
  const worker = async () => {
    for (let file = pending.shift(); file; file = pending.shift()) {
      if ("deleted" in file) entries.push({ path: file.path, mode: "100644", type: "blob", sha: null });
      else entries.push({ path: file.path, mode: file.mode, type: "blob", sha: await upload(Buffer.from(file.contentBase64, "base64")) });
    }
  };
  await Promise.all(Array.from({ length: BLOB_UPLOADS }, worker));
  return entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

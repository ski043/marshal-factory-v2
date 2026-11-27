import { RepoFullName } from "@factory/core";
import { FakeGitHub, HUMAN, type Throttle, WEB_FLOW } from "@factory/testing";
import { beforeEach, describe, expect, test } from "bun:test";
import { gitHubApp } from "./app";
import { type ChangeSet, changeSetDigest } from "./changes";
import type { RetryPolicy } from "./http";
import { type PrTarget, pullRequests } from "./pulls";
import { type BranchHeads, MAX_BLOB_UPLOADS, pushChanges } from "./push";

const repo = RepoFullName.parse("ski043/marshal-factory-demo");
const b64 = (text: string) => Buffer.from(text).toString("base64");

let github: FakeGitHub;
let baseSha: string;
let prs: ReturnType<typeof pullRequests>;
let target: PrTarget;
let recorded: string[];
let waits: number[];
const retry: RetryPolicy = { attempts: 6, maxWaitMs: 300_000, sleep: async (ms) => void waits.push(ms), now: () => 1_000_000 };

beforeEach(() => {
  github = new FakeGitHub();
  baseSha = github.seedRepo(repo, { "README.md": "hello\n", "old.txt": "remove me\n", "build.sh": { mode: "100755", content: "make\n" } });
  prs = pullRequests(gitHubApp({ appId: github.appId, privateKey: github.privateKey }, { fetch: github.fetch }), github.fetch, { retry });
  target = { repo, base: { branch: "main", sha: baseSha }, head: { branch: "factory/FAC-5" }, title: "Say hello louder", body: "Turn 1" };
  recorded = [];
  waits = [];
});

const heads = (owned: readonly string[] = [], bases: readonly string[] = [], baseOfOwned = baseSha): BranchHeads => ({
  baseOfOwned: new Map(owned.map((sha) => [sha, baseOfOwned])),
  bases,
  record: async (sha) => {
    expect(github.refs.get(`${repo}#factory/FAC-5`), "recorded before the branch moves").not.toBe(sha);
    recorded.push(sha);
  },
});
const writesOf = () => github.writes().map((call) => `${call.method} ${call.path.replace(`/repos/${repo}`, "")}`);
const posts = (path: string) => writesOf().filter((call) => call === `POST ${path}`).length;

const changes = (files: ChangeSet["files"], extra: Partial<ChangeSet> = {}): ChangeSet => ({ baseSha, files, truncated: false, markers: [], ...extra });

const firstChange = () =>
  changes([
    { path: "README.md", mode: "100644", contentBase64: b64("HELLO\n") },
    { path: "old.txt", deleted: true },
    { path: "scripts/run.sh", mode: "100755", contentBase64: b64("#!/bin/sh\necho hi\n") },
    { path: "latest", mode: "120000", contentBase64: b64("scripts/run.sh") },
  ]);

test("a first openOrUpdate uploads blobs, builds a tree on the base, commits, creates the branch and opens the PR", async () => {
  const outcome = await prs.openOrUpdate(target, firstChange(), heads());

  expect(outcome).toMatchObject({ kind: "pr", number: 1, url: `https://github.com/${repo}/pull/1`, commit: "created", pr: "opened" });
  if (outcome.kind !== "pr") throw new Error("expected a PR");
  expect(github.refs.get(`${repo}#factory/FAC-5`)).toBe(outcome.headSha);
  expect(github.commits.get(outcome.headSha)?.parents).toEqual([baseSha]);
  expect(github.filesAt(outcome.headSha)).toEqual({
    "README.md": { mode: "100644", content: "HELLO\n" },
    "build.sh": { mode: "100755", content: "make\n" },
    "scripts/run.sh": { mode: "100755", content: "#!/bin/sh\necho hi\n" },
    latest: { mode: "120000", content: "scripts/run.sh" },
  });
  expect(github.pulls).toEqual([expect.objectContaining({ head: "factory/FAC-5", base: "main", title: "Say hello louder", state: "open" })]);
  expect(writesOf(), "text files ride in the tree; only the symlink is its own blob").toEqual(["POST /git/blobs", "POST /git/trees", "POST /git/commits", "POST /git/refs", "POST /pulls"]);
  expect(recorded).toEqual([outcome.headSha]);
});

test("a repeat with the same change set makes no commit and moves no ref, and returns the same PR, even when the earlier head was never recorded", async () => {
  const first = await prs.openOrUpdate(target, firstChange(), heads());
  const commits = posts("/git/commits");

  const reordered = changes([...firstChange().files].reverse());
  const second = await prs.openOrUpdate(target, reordered, heads());

  expect(posts("/git/commits")).toBe(commits);
  expect(posts("/git/blobs"), "the symlink's blob is already in the branch's tree").toBe(1);
  expect(writesOf().filter((call) => call.includes("/git/refs"))).toEqual(["POST /git/refs"]);
  expect(second).toEqual({ ...first, commit: "unchanged", pr: "existing" } as typeof second);
  expect(github.pulls).toHaveLength(1);
});

test("a changed change set fast-forwards the branch and keeps one PR", async () => {
  const first = await prs.openOrUpdate(target, firstChange(), heads());
  if (first.kind !== "pr") throw new Error("expected a PR");

  const next = changes([...firstChange().files, { path: "NOTES.md", mode: "100644", contentBase64: b64("turn 2\n") }]);
  const second = await prs.openOrUpdate({ ...target, title: "Turn 2 title" }, next, heads([first.headSha]));

  expect(second).toMatchObject({ kind: "pr", number: first.number, commit: "created", pr: "existing" });
  if (second.kind !== "pr") throw new Error("expected a PR");
  expect(github.commits.get(second.headSha)?.parents).toEqual([first.headSha]);
  expect(github.filesAt(second.headSha)["NOTES.md"]).toEqual({ mode: "100644", content: "turn 2\n" });
  expect(github.filesAt(second.headSha)["old.txt"]).toBeUndefined();
  expect(github.pulls).toHaveLength(1);
});

test("a branch whose head this factory did not record is refused before anything is written", async () => {
  const first = await prs.openOrUpdate(target, firstChange(), heads());
  if (first.kind !== "pr") throw new Error("expected a PR");
  const human = github.pushAsHuman(repo, "factory/FAC-5", { "README.md": "a reviewer's fix\n" });
  const writesBefore = github.writes().length;

  const outcome = await prs.openOrUpdate(target, changes([{ path: "README.md", mode: "100644", contentBase64: b64("mine\n") }]), heads([first.headSha]));

  expect(outcome).toMatchObject({ kind: "refused", reason: "head_unknown" });
  expect(github.writes().length).toBe(writesBefore);
  expect(github.refs.get(`${repo}#factory/FAC-5`)).toBe(human);
});

test.each([
  ["a collaborator", {}],
  ["a collaborator claiming the App's bot as author and committer", { claimedAs: { name: "marshal-factory-test[bot]", email: "9000001+marshal-factory-test[bot]@users.noreply.github.com" } }],
  ["GitHub's web editor, signed by GitHub for a collaborator", { viaWebEditor: true }],
] as const)("a commit by %s that carries the change set's own digest trailer is refused as head_unknown", async (_who, options) => {
  const set = changes([{ path: "README.md", mode: "100644", contentBase64: b64("HELLO\n") }]);
  const forged = github.pushAsHuman(repo, "factory/FAC-5", { "README.md": "HELLO\n" }, { ...options, message: `Say hello louder\n\nFactory-Changes: ${changeSetDigest(set)}` });
  const writesBefore = github.writes().length;

  expect(await prs.openOrUpdate(target, set, heads())).toMatchObject({ kind: "refused", reason: "head_unknown" });
  expect(github.writes().length).toBe(writesBefore);
  expect(github.refs.get(`${repo}#factory/FAC-5`)).toBe(forged);
  expect(github.pulls).toEqual([]);
});

async function appCommit(files: Record<string, string>, parent: string, message: string, parents: readonly string[] = [parent]) {
  const app = gitHubApp({ appId: github.appId, privateKey: github.privateKey }, { fetch: github.fetch });
  const { token } = await app.token(repo, "push");
  const api = async (path: string, body: unknown) => {
    const response = await github.fetch(`https://api.github.com/repos/${repo}/git${path}`, { method: "POST", headers: { authorization: `token ${token}` }, body: JSON.stringify(body) });
    return ((await response.json()) as { sha: string }).sha;
  };
  const baseTree = github.commits.get(parent)?.tree ?? "";
  const tree = await api("/trees", { base_tree: baseTree, tree: Object.entries(files).map(([path, content]) => ({ path, mode: "100644", type: "blob", content })) });
  const sha = await api("/commits", { message, tree, parents });
  github.refs.set(`${repo}#factory/FAC-5`, sha);
  return sha;
}

test.each([
  ["whose tree is not the one the change set builds", { files: { "README.md": "something else\n" }, onTop: "base" }],
  ["on top of a head the attempt never recorded, with the very tree the set builds", { files: { "README.md": "HELLO\n" }, onTop: "stranger" }],
] as const)("an App-signed head with the change set's trailer %s is refused as head_unknown", async (_case, { files, onTop }) => {
  const set = changes([{ path: "README.md", mode: "100644", contentBase64: b64("HELLO\n") }]);
  const parent = onTop === "base" ? baseSha : github.pushAsHuman(repo, "factory/FAC-5", {}, { message: "an empty commit, so the trees still match" });
  const head = await appCommit(files, parent, `Say hello louder\n\nFactory-Changes: ${changeSetDigest(set)}`);

  expect(await prs.openOrUpdate(target, set, heads())).toMatchObject({ kind: "refused", reason: "head_unknown" });
  expect(github.refs.get(`${repo}#factory/FAC-5`)).toBe(head);
  expect(posts("/git/commits"), "only the planted commit").toBe(1);
});

describe("a moved base", () => {
  const conflictTarget = (base: string): PrTarget => ({ ...target, base: { branch: "main", sha: base } });
  const resolved = (base: string) => changes([{ path: "README.md", mode: "100644", contentBase64: b64("HELLO, WORLD\n") }], { baseSha: base });
  const refWrites: unknown[] = [];
  const recordingRefs: typeof github.fetch = async (url, init) => {
    if (init.method === "PATCH" && url.includes("/git/refs/")) refWrites.push(JSON.parse(String(init.body)));
    return github.fetch(url, init);
  };

  async function openThenMoveMain() {
    const first = await prs.openOrUpdate(target, firstChange(), heads());
    if (first.kind !== "pr") throw new Error("expected a PR");
    const moved = github.pushAsHuman(repo, "main", { "README.md": "hello world\n", "MAIN.md": "main's own change\n" });
    return { first: first.headSha, moved };
  }

  test("a moved base creates a two-parent commit on the new base's tree, as a fast-forward with no force", async () => {
    const { first, moved } = await openThenMoveMain();
    refWrites.length = 0;
    const recording = pullRequests(gitHubApp({ appId: github.appId, privateKey: github.privateKey }, { fetch: recordingRefs }), recordingRefs, { retry });

    const merged = await recording.openOrUpdate(conflictTarget(moved), resolved(moved), heads([first], [baseSha, moved]));

    expect(merged).toMatchObject({ kind: "pr", number: 1, commit: "created", pr: "existing" });
    if (merged.kind !== "pr") throw new Error("expected a PR");
    expect(github.commits.get(merged.headSha)?.parents, "the owned head first, then the new base").toEqual([first, moved]);
    expect(github.filesAt(merged.headSha), "main's tree with the change on top").toEqual({
      "README.md": { mode: "100644", content: "HELLO, WORLD\n" },
      "MAIN.md": { mode: "100644", content: "main's own change\n" },
      "build.sh": { mode: "100755", content: "make\n" },
      "old.txt": { mode: "100644", content: "remove me\n" },
    });
    expect(refWrites).toEqual([{ sha: merged.headSha, force: false }]);
    expect(github.refs.get(`${repo}#factory/FAC-5`)).toBe(merged.headSha);
    expect(recorded.at(-1)).toBe(merged.headSha);
  });

  test.each([
    ["checked before the merge commit is made", Number.POSITIVE_INFINITY, 0],
    ["refused by GitHub when a cut-short tree listing hid it", 1, 1],
  ] as const)("a main that changed .github/workflows is refused as base_changes_workflows, %s, and the branch stays", async (_how, listingLimit, commits) => {
    const first = await prs.openOrUpdate(target, firstChange(), heads());
    if (first.kind !== "pr") throw new Error("expected a PR");
    const moved = github.pushAsHuman(repo, "main", { "README.md": "hello world\n", ".github/workflows/ci.yml": "on: push\n" });
    github.treeListingLimit = listingLimit;
    const before = posts("/git/commits");

    const outcome = await prs.openOrUpdate(conflictTarget(moved), resolved(moved), heads([first.headSha], [baseSha, moved]));

    expect(outcome).toMatchObject({ kind: "refused", reason: "base_changes_workflows", detail: expect.stringContaining(".github/workflows") });
    expect(github.refs.get(`${repo}#factory/FAC-5`)).toBe(first.headSha);
    expect(posts("/git/commits") - before).toBe(commits);
  });

  test("a later push on the same base has one parent", async () => {
    const { first, moved } = await openThenMoveMain();
    const merged = await prs.openOrUpdate(conflictTarget(moved), resolved(moved), heads([first], [baseSha, moved]));
    if (merged.kind !== "pr") throw new Error("expected a PR");
    const owned: BranchHeads = { ...heads(), baseOfOwned: new Map([[first, baseSha], [merged.headSha, moved]]), bases: [baseSha, moved] };

    const third = await prs.openOrUpdate(conflictTarget(moved), changes([...resolved(moved).files, { path: "NOTES.md", mode: "100644", contentBase64: b64("third\n") }], { baseSha: moved }), owned);

    expect(third).toMatchObject({ kind: "pr", commit: "created" });
    if (third.kind !== "pr") throw new Error("expected a PR");
    expect(github.commits.get(third.headSha)?.parents).toEqual([merged.headSha]);
    expect(github.filesAt(third.headSha)["MAIN.md"], "main's change stays").toEqual({ mode: "100644", content: "main's own change\n" });
  });

  test("an unrecorded two-parent head with a recorded base and our trailer is adopted, and any other two-parent head is head_unknown", async () => {
    const { first, moved } = await openThenMoveMain();
    const set = resolved(moved);
    const trailer = `Say hello louder\n\nFactory-Changes: ${changeSetDigest(set)}`;
    const files = { "README.md": "HELLO, WORLD\n" };
    const lost = await appCommit(files, moved, trailer, [first, moved]);
    const writes = github.writes().length;

    expect(await prs.openOrUpdate(conflictTarget(moved), set, heads([first], [baseSha, moved]))).toMatchObject({ kind: "pr", headSha: lost, commit: "unchanged" });
    expect(writesOf().slice(writes), "only the tree it compares against; no commit, no ref write").toEqual(["POST /git/trees"]);

    const stranger = github.pushAsHuman(repo, "elsewhere", { "OTHER.md": "x\n" });
    const shapes: [string, string[]][] = [
      ["a second parent no refresh recorded", [first, stranger]],
      ["a first parent the attempt never pushed", [stranger, moved]],
      ["three parents", [first, moved, stranger]],
    ];
    for (const [shape, parents] of shapes) {
      const head = await appCommit(files, moved, trailer, parents);
      expect(await prs.openOrUpdate(conflictTarget(moved), set, heads([first], [baseSha, moved])), shape).toMatchObject({ kind: "refused", reason: "head_unknown" });
      expect(github.refs.get(`${repo}#factory/FAC-5`), shape).toBe(head);
    }
  });
});

test("conflict markers are refused as unresolved_markers", async () => {
  const resolved = "<<<<<<< HEAD\nHELLO\n=======\nhello world\n>>>>>>> origin/main\n";
  const marked = changes([{ path: "README.md", mode: "100644", contentBase64: b64(resolved) }], { markers: ["README.md"] });
  expect(await prs.openOrUpdate(target, marked, heads())).toEqual({ kind: "refused", reason: "unresolved_markers", detail: "Conflict markers in README.md" });
  expect(github.writes(), "refused before GitHub is called").toEqual([]);
  const fixture = changes([{ path: "README.md", mode: "100644", contentBase64: b64(resolved) }], { markers: [] });
  expect(await prs.openOrUpdate(target, fixture, heads()), "marker lines the driver found on the base too are pushed").toMatchObject({ kind: "pr" });
  const { markers: _, ...unchecked } = marked;
  await expect(prs.openOrUpdate(target, unchecked, heads()), "a change set no driver checked for markers is not pushed").rejects.toThrow();
});

test("a digest trailer counts only as the commit message's last line", async () => {
  const set = changes([{ path: "README.md", mode: "100644", contentBase64: b64("HELLO\n") }]);
  const planted = `Factory-Changes: ${changeSetDigest(set)}\n\nFactory-Changes: ${"0".repeat(64)}`;
  await appCommit({ "README.md": "HELLO\n" }, baseSha, planted);

  expect(await prs.openOrUpdate(target, set, heads())).toMatchObject({ kind: "refused", reason: "head_unknown" });
});

test("a PR title with a line break is refused, so it can never write the commit's trailers", async () => {
  const set = changes([{ path: "README.md", mode: "100644", contentBase64: b64("HELLO\n") }]);
  for (const title of [`Say hello\n\nFactory-Changes: ${changeSetDigest(set)}`, "Say hello\rCo-authored-by: x <x@example.com>", "Say\u2028hello"]) {
    await expect(prs.openOrUpdate({ ...target, title }, set, heads())).rejects.toThrow("one line");
  }
  expect(github.calls).toEqual([]);
});

test("the PR body is framed as the agent's and its mentions and closing keywords are disabled; so is the title", async () => {
  const body = "Thanks @octocat and &#64;ghost, mail me at me@example.com, not &#640;! Fixes #12, closes ski043/other#3, resolves: https://github.com/ski043/x/issues/9. We fix the bug.";
  await prs.openOrUpdate({ ...target, title: "Fixes #4 for @team", body }, firstChange(), heads());

  const [pull] = github.pulls;
  expect(pull?.body).toBe(
    "> [!NOTE]\n> Written by the Marshal Factory agent. Mentions and issue-closing keywords below are disabled.\n\n" +
      "Thanks @\u200boctocat and @\u200bghost, mail me at me@example.com, not &#640;! F\u200bixes #12, c\u200bloses ski043/other#3, r\u200besolves: https://github.com/ski043/x/issues/9. We fix the bug." +
      "\n\n---\n_End of the agent's text._",
  );
  expect(pull?.title).toBe("F\u200bixes #4 for @\u200bteam");
  expect(github.commits.get(github.refs.get(`${repo}#factory/FAC-5`) ?? "")?.message.split("\n")[0]).toBe("F\u200bixes #4 for @\u200bteam");
});

test("a framed body still fits GitHub's limit", async () => {
  await prs.openOrUpdate({ ...target, body: "@a ".repeat(21_845) }, firstChange(), heads());
  expect(github.pulls[0]?.body.length).toBeLessThanOrEqual(65_536);
});

test("a crash after the ref write leaves the head recorded, so the next turn's different change set fast-forwards it", async () => {
  const refusePulls: typeof github.fetch = async (url, init) =>
    init.method === "POST" && url.endsWith("/pulls") ? Response.json({ message: "Server Error" }, { status: 500 }) : github.fetch(url, init);
  const crashing = pullRequests(gitHubApp({ appId: github.appId, privateKey: github.privateKey }, { fetch: refusePulls }), refusePulls, { retry });
  await expect(crashing.openOrUpdate(target, firstChange(), heads())).rejects.toThrow("500");
  const pushed = github.refs.get(`${repo}#factory/FAC-5`);
  expect(recorded).toEqual([pushed ?? ""]);

  const next = changes([{ path: "NOTES.md", mode: "100644", contentBase64: b64("turn 2\n") }]);
  const outcome = await prs.openOrUpdate(target, next, heads(recorded));
  expect(outcome).toMatchObject({ kind: "pr", commit: "created", pr: "opened" });
  if (outcome.kind !== "pr") throw new Error("expected a PR");
  expect(github.commits.get(outcome.headSha)?.parents).toEqual([pushed ?? ""]);
});

test("the factory's own commit is GitHub-verified, authored by the App's bot and committed by GitHub", async () => {
  const outcome = await prs.openOrUpdate(target, firstChange(), heads());
  if (outcome.kind !== "pr") throw new Error("expected a PR");

  expect(github.commits.get(outcome.headSha)).toMatchObject({ author: github.bot, committer: WEB_FLOW, signer: "web-flow" });
  expect(github.commits.get(baseSha)).toMatchObject({ author: HUMAN, signer: null });
});

test("a branch head in the shape GitHub gave the App's real commit 4b95343 is the factory's own, and nothing is written", async () => {
  const realBase = "1e08bd75693f8b43d3c866273c6ca57258f7bb95";
  const real = {
    sha: "4b953434503e118c7f7edb9444c25c2f63ec2008",
    tree: { sha: "3e90d67516ffb8a04f0c02526be9e934e49f23e0" },
    message: 'Add hello.txt containing "hi"\n\nFactory-Changes: 34399aaaca4211b1d0aa3b71971d9ccecdf9995c04a5e1baf829162fd59e0fe4',
    author: { name: "marshal-factory-9f4514[bot]", email: "361059021+marshal-factory-9f4514[bot]@users.noreply.github.com", date: "2026-11-25T09:34:22Z" },
    committer: { name: "GitHub", email: "noreply@github.com", date: "2026-11-25T09:34:22Z" },
    parents: [{ sha: realBase }],
    verification: { verified: true, reason: "valid", signature: "-----BEGIN PGP SIGNATURE-----", payload: "tree …", verified_at: "2026-11-25T09:34:22Z" },
  };
  const calls: string[] = [];
  const realGitHub = async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname.replace(`/repos/${repo}/git`, "");
    calls.push(`${init.method} ${path}`);
    if (init.method === "GET" && path === "/ref/heads/factory/d-zjz6mfwm") return Response.json({ ref: "refs/heads/factory/d-zjz6mfwm", object: { sha: real.sha, type: "commit" } });
    if (init.method === "GET" && path === `/commits/${real.sha}`) return Response.json(real);
    if (init.method === "GET" && path === `/commits/${realBase}`) return Response.json({ ...real, sha: realBase, tree: { sha: "b".repeat(40) }, parents: [] });
    if (init.method === "POST" && path === "/trees") {
      const body = JSON.parse(String(init.body)) as { base_tree: string; tree: unknown[] };
      if (body.base_tree === "b".repeat(40) && JSON.stringify(body.tree) === JSON.stringify([{ path: "hello.txt", mode: "100644", type: "blob", content: "hi\n" }])) return Response.json({ sha: real.tree.sha });
    }
    return Response.json({ message: "Not Found" }, { status: 404 });
  };

  const pushed = await pushChanges(realGitHub, "ghs_test", {
    repo,
    baseSha: realBase,
    branch: "factory/d-zjz6mfwm",
    title: 'Add hello.txt containing "hi"',
    changes: { baseSha: realBase, files: [{ path: "hello.txt", mode: "100644", contentBase64: b64("hi\n") }], truncated: false, markers: [] },
    heads: { baseOfOwned: new Map(), bases: [], record: async () => {} },
    botLogin: async () => "marshal-factory-9f4514[bot]",
  });

  expect(pushed).toEqual({ kind: "pushed", headSha: real.sha, commit: "unchanged" });
  expect(calls).toEqual(["GET /ref/heads/factory/d-zjz6mfwm", `GET /commits/${real.sha}`, `GET /commits/${realBase}`, "POST /trees"]);
});

test("an empty or truncated change set is refused without touching GitHub", async () => {
  expect(await prs.openOrUpdate(target, changes([]), heads())).toMatchObject({ kind: "refused", reason: "empty" });
  expect(await prs.openOrUpdate(target, changes(firstChange().files, { truncated: true }), heads())).toMatchObject({ kind: "refused", reason: "truncated" });
  expect(github.writes()).toEqual([]);
  expect(github.pulls).toEqual([]);
});

test("a change set touching anything under .github is refused before GitHub is called, naming each path", async () => {
  const set = changes([
    { path: "README.md", mode: "100644", contentBase64: b64("HELLO\n") },
    { path: ".github/workflows/test.yml", mode: "100644", contentBase64: b64("on: push\n") },
    { path: ".github/workflows/old.yml", deleted: true },
    { path: ".github/CODEOWNERS", mode: "100644", contentBase64: b64("* @me\n") },
  ]);

  expect(await prs.openOrUpdate(target, set, heads())).toEqual({
    kind: "refused",
    reason: "github_files",
    detail: "Files under .github: .github/workflows/test.yml, .github/workflows/old.yml, .github/CODEOWNERS",
  });
  expect(github.calls).toEqual([]);
});

test.each([".github", ".GitHub/workflows/ci.yml", ".GITHUB/dependabot.yml", ".github./x.yml", ".github /x.yml", "\uff0egithub/x.yml", ".gi\u200bthub/x.yml", ".gi\u0307thub/x", ".g\u0130thub/x", ".gıthub/x"])(
  "%j is a .github path in any case or spelling, written or deleted",
  async (path) => {
    for (const file of [{ path, mode: "100644" as const, contentBase64: b64("x") }, { path, deleted: true as const }]) {
      expect(await prs.openOrUpdate(target, changes([file]), heads())).toMatchObject({ kind: "refused", reason: "github_files" });
    }
    expect(github.calls).toEqual([]);
  },
);

test.each(["docs/.github/notes.md", ".githubx/a", "github/a"])("%j is not under the repo's .github", async (path) => {
  expect(await prs.openOrUpdate(target, changes([{ path, mode: "100644", contentBase64: b64("x") }]), heads())).toMatchObject({ kind: "pr" });
});

test("a change set carrying a secret's value in a path, a file or the PR text is refused without naming the value", async () => {
  const secret = "sk-ant-api03-very-secret-value";
  const guarded = pullRequests(gitHubApp({ appId: github.appId, privateKey: github.privateKey }, { fetch: github.fetch }), github.fetch, {
    retry,
    secrets: [{ name: "ANTHROPIC_API_KEY", value: secret }],
  });
  const leak = changes([
    { path: "README.md", mode: "100644", contentBase64: b64(`key=${secret}\n`) },
    { path: `notes/${secret}.txt`, mode: "100644", contentBase64: b64("x") },
    { path: "bin.dat", mode: "100644", contentBase64: Buffer.concat([Buffer.from([0, 1]), Buffer.from(secret)]).toString("base64") },
  ]);

  const outcome = await guarded.openOrUpdate(target, leak, heads());
  expect(outcome).toEqual({ kind: "refused", reason: "secret_in_changes", detail: "ANTHROPIC_API_KEY appears in README.md, notes/<ANTHROPIC_API_KEY>.txt, bin.dat" });
  expect(JSON.stringify(outcome)).not.toContain(secret);
  const underGitHub = await guarded.openOrUpdate(target, changes([{ path: `.github/${secret}.yml`, mode: "100644", contentBase64: b64("x") }]), heads());
  expect(underGitHub).toMatchObject({ kind: "refused", reason: "secret_in_changes" });
  expect(JSON.stringify(underGitHub)).not.toContain(secret);
  expect(await guarded.openOrUpdate({ ...target, body: `see ${secret}` }, firstChange(), heads())).toEqual({
    kind: "refused",
    reason: "secret_in_changes",
    detail: "ANTHROPIC_API_KEY appears in the PR title or body",
  });
  expect(github.calls).toEqual([]);
  expect(await guarded.openOrUpdate(target, firstChange(), heads())).toMatchObject({ kind: "pr" });
});

test("the fake GitHub, like GitHub, rejects a branch write that changes a workflow when the token lacks the Workflows permission", async () => {
  const app = gitHubApp({ appId: github.appId, privateKey: github.privateKey }, { fetch: github.fetch });
  const { token } = await app.token(repo, "push");
  const push = pushChanges(github.fetch, token, {
    repo,
    baseSha,
    branch: "factory/FAC-5",
    title: "CI",
    changes: changes([{ path: ".github/workflows/test.yml", mode: "100644", contentBase64: b64("on: push\n") }]),
    heads: { baseOfOwned: new Map(), bases: [], record: async () => {} },
    botLogin: app.botLogin,
  });

  await expect(push).rejects.toThrow("without `workflows` permission");
  expect(github.refs.has(`${repo}#factory/FAC-5`)).toBe(false);
});

test("push and PR calls each mint a token for this one repo with only the permission they need", async () => {
  await prs.openOrUpdate(target, firstChange(), heads());

  expect(github.minted).toEqual([
    { installation: 1, repositories: ["marshal-factory-demo"], permissions: { contents: "write", metadata: "read" } },
    { installation: 1, repositories: ["marshal-factory-demo"], permissions: { pull_requests: "write", contents: "read", metadata: "read" } },
  ]);
});

test("the target must be a factory branch, and paths must stay inside the repo and out of .git", async () => {
  const write = (path: string) => changes([{ path, mode: "100644", contentBase64: b64("x") }]);
  await expect(prs.openOrUpdate({ ...target, head: { branch: "main" } }, firstChange(), heads())).rejects.toThrow("factory/<key>");
  await expect(prs.openOrUpdate(target, write(".git/hooks/pre-commit"), heads())).rejects.toThrow("outside .git");
  await expect(prs.openOrUpdate(target, write("../escape"), heads())).rejects.toThrow("inside the repo");
  await expect(prs.openOrUpdate(target, write("/etc/passwd"), heads())).rejects.toThrow("inside the repo");
  await expect(prs.openOrUpdate(target, { ...firstChange(), baseSha: "f".repeat(40) }, heads())).rejects.toThrow("but the PR's base is");
  expect(github.calls).toEqual([]);
});

test("the host refuses a change set past the driver's limits even when it claims not to be truncated", async () => {
  const file = (n: number) => ({ path: `f${n}.txt`, mode: "100644" as const, contentBase64: b64("x") });
  await expect(prs.openOrUpdate(target, changes(Array.from({ length: 2_001 }, (_, n) => file(n))), heads())).rejects.toThrow("2000");
  const big = { path: "big.bin", mode: "100644" as const, contentBase64: Buffer.alloc(20 * 1024 * 1024 + 1).toString("base64") };
  await expect(prs.openOrUpdate(target, changes([big]), heads())).rejects.toThrow("larger than");
  expect(github.calls).toEqual([]);
});

const binary = (n: number) => ({ path: `img/${n}.bin`, mode: "100644" as const, contentBase64: Buffer.from([0, n % 256, n >> 8]).toString("base64") });

test(`more than ${MAX_BLOB_UPLOADS} new blobs are refused before anything is written`, async () => {
  const outcome = await prs.openOrUpdate(target, changes(Array.from({ length: MAX_BLOB_UPLOADS + 1 }, (_, n) => binary(n))), heads());
  expect(outcome).toMatchObject({ kind: "refused", reason: "truncated", detail: expect.stringContaining(`at most ${MAX_BLOB_UPLOADS}`) });
  expect(github.writes()).toEqual([]);
});

test(`blobs the branch already holds don't count toward the ${MAX_BLOB_UPLOADS} uploads`, async () => {
  const first = await prs.openOrUpdate(target, changes(Array.from({ length: MAX_BLOB_UPLOADS }, (_, n) => binary(n))), heads());
  if (first.kind !== "pr") throw new Error("expected a PR");
  const next = await prs.openOrUpdate(target, changes(Array.from({ length: MAX_BLOB_UPLOADS + 1 }, (_, n) => binary(n))), heads([first.headSha]));
  expect(next).toMatchObject({ kind: "pr", commit: "created" });
  expect(posts("/git/blobs")).toBe(MAX_BLOB_UPLOADS + 1);
});

test("when GitHub truncates the branch's tree listing, blobs it left out are looked up, so a small change is neither refused nor re-uploaded", async () => {
  const first = await prs.openOrUpdate(target, changes(Array.from({ length: MAX_BLOB_UPLOADS }, (_, n) => binary(n))), heads());
  if (first.kind !== "pr") throw new Error("expected a PR");
  github.treeListingLimit = 2;
  const next = await prs.openOrUpdate(target, changes(Array.from({ length: MAX_BLOB_UPLOADS + 1 }, (_, n) => binary(n))), heads([first.headSha]));
  expect(next).toMatchObject({ kind: "pr", commit: "created" });
  expect(posts("/git/blobs")).toBe(MAX_BLOB_UPLOADS + 1);
  if (next.kind !== "pr") throw new Error("expected a PR");
  const tree = github.trees.get(github.commits.get(next.headSha)?.tree ?? "") ?? new Map();
  expect([...tree.keys()].filter((path) => path.startsWith("img/"))).toHaveLength(MAX_BLOB_UPLOADS + 1);
  const added = binary(MAX_BLOB_UPLOADS);
  expect(github.blobs.get(tree.get(added.path)?.sha ?? "")).toEqual(Buffer.from(added.contentBase64, "base64"));
});

test(`when the tree listing is truncated, more than ${MAX_BLOB_UPLOADS} blobs GitHub lacks are still refused before anything is written`, async () => {
  github.treeListingLimit = 1;
  const outcome = await prs.openOrUpdate(target, changes(Array.from({ length: 2 * MAX_BLOB_UPLOADS }, (_, n) => binary(n))), heads());
  expect(outcome).toMatchObject({ kind: "refused", reason: "truncated", detail: expect.stringContaining(`at most ${MAX_BLOB_UPLOADS}`) });
  expect(github.writes()).toEqual([]);
  expect(github.calls.filter((call) => call.method === "GET" && call.path.includes("/git/blobs/")).length).toBeLessThan(2 * MAX_BLOB_UPLOADS);
});

test("a thousand text files cost one tree request and no blob uploads", async () => {
  const files = Array.from({ length: 1_000 }, (_, n) => ({ path: `src/${n}.ts`, mode: "100644" as const, contentBase64: b64(`export const n = ${n};\n`) }));
  const outcome = await prs.openOrUpdate(target, changes(files), heads());
  expect(outcome).toMatchObject({ kind: "pr" });
  expect(writesOf()).toEqual(["POST /git/trees", "POST /git/commits", "POST /git/refs", "POST /pulls"]);
  if (outcome.kind === "pr") expect(github.filesAt(outcome.headSha)["src/999.ts"]).toEqual({ mode: "100644", content: "export const n = 999;\n" });
});

test("text past one tree request's budget goes in chained tree requests that build the same tree", async () => {
  const chunk = "x".repeat(100 * 1024);
  const files = Array.from({ length: 50 }, (_, n) => ({ path: `data/${n}.txt`, mode: "100644" as const, contentBase64: b64(chunk) }));
  const outcome = await prs.openOrUpdate(target, changes(files), heads());
  expect(posts("/git/trees")).toBe(2);
  if (outcome.kind !== "pr") throw new Error("expected a PR");
  expect(Object.keys(github.filesAt(outcome.headSha)).filter((path) => path.startsWith("data/"))).toHaveLength(50);
});

test("a blob the branch's tree already holds is not uploaded again", async () => {
  const image = { path: "logo.png", mode: "100644" as const, contentBase64: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0]).toString("base64") };
  const first = await prs.openOrUpdate(target, changes([image]), heads());
  if (first.kind !== "pr") throw new Error("expected a PR");
  expect(posts("/git/blobs")).toBe(1);

  const second = await prs.openOrUpdate(target, changes([image, { path: "NOTES.md", mode: "100644", contentBase64: b64("more\n") }]), heads([first.headSha]));
  expect(second).toMatchObject({ kind: "pr", commit: "created" });
  expect(posts("/git/blobs")).toBe(1);
});

test.each([
  ["a 403 secondary rate limit with retry-after", { status: 403, retryAfterSeconds: 7 }, [7_000, 7_000]],
  ["a 429 with retry-after", { status: 429, retryAfterSeconds: 3 }, [3_000, 3_000]],
  ["a 403 with the hourly limit spent", { status: 403, resetAt: 1_030 }, [31_000, 31_000]],
  ["a 403 secondary rate limit with no headers, doubling", { status: 403 }, [60_000, 120_000]],
] as const satisfies readonly (readonly [string, Throttle, readonly number[]])[])("%s is waited out and the push goes on", async (_case, throttle, expected) => {
  const outcome = await prs.openOrUpdate(target, firstChange(), heads());
  expect(outcome).toMatchObject({ kind: "pr" });
  const calls = github.calls.length;
  github.tokenThrottles.push(throttle, throttle);

  const next = await prs.openOrUpdate(target, changes([...firstChange().files, { path: "NOTES.md", mode: "100644", contentBase64: b64("2\n") }]), heads(recorded));
  expect(next).toMatchObject({ kind: "pr", commit: "created", pr: "existing" });
  expect(waits).toEqual([...expected]);
  expect(github.calls.slice(calls).filter((call) => call.path.endsWith("/git/ref/heads/factory/FAC-5")), "the throttled read was sent again").toHaveLength(3);
});

test("a rate limit that outlasts the retries fails the call with GitHub's error", async () => {
  github.tokenThrottles.push(...Array.from({ length: 6 }, () => ({ status: 429 as const, retryAfterSeconds: 1 })));
  await expect(prs.openOrUpdate(target, firstChange(), heads())).rejects.toThrow("returned 429");
  expect(waits).toEqual([1_000, 1_000, 1_000, 1_000, 1_000]);
});

test("a PR opened by a concurrent run between the lookup and the create is found instead of duplicated", async () => {
  const fetchWithRace: typeof github.fetch = async (url, init) => {
    if (init.method === "POST" && url.endsWith("/pulls")) {
      github.pulls.push({ repo, number: 7, head: "factory/FAC-5", base: "main", title: "raced", body: "", state: "open", merged: null, draft: false, mergeable: true, author: github.bot.name });
    }
    return github.fetch(url, init);
  };
  const racing = pullRequests(gitHubApp({ appId: github.appId, privateKey: github.privateKey }, { fetch: fetchWithRace }), fetchWithRace);

  expect(await racing.openOrUpdate(target, firstChange(), heads())).toMatchObject({ kind: "pr", number: 7, pr: "existing" });
  expect(github.pulls).toHaveLength(1);
});

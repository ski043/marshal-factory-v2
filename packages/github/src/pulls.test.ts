import { RepoFullName } from "@factory/core";
import { FakeGitHub, HUMAN, WEB_FLOW } from "@factory/testing";
import { beforeEach, expect, test } from "bun:test";
import { gitHubApp } from "./app";
import { type ChangeSet, changeSetDigest } from "./changes";
import { type PrTarget, pullRequests } from "./pulls";
import { pushChanges } from "./push";

const repo = RepoFullName.parse("ski043/marshal-factory-demo");
const b64 = (text: string) => Buffer.from(text).toString("base64");

let github: FakeGitHub;
let baseSha: string;
let prs: ReturnType<typeof pullRequests>;
let target: PrTarget;

beforeEach(() => {
  github = new FakeGitHub();
  baseSha = github.seedRepo(repo, { "README.md": "hello\n", "old.txt": "remove me\n", "build.sh": { mode: "100755", content: "make\n" } });
  prs = pullRequests(gitHubApp({ appId: github.appId, privateKey: github.privateKey }, { fetch: github.fetch }), github.fetch);
  target = { repo, base: { branch: "main", sha: baseSha }, head: { branch: "factory/FAC-5" }, title: "Say hello louder", body: "Turn 1" };
});

const changes = (files: ChangeSet["files"], extra: Partial<ChangeSet> = {}): ChangeSet => ({ baseSha, files, truncated: false, ...extra });

const firstChange = () =>
  changes([
    { path: "README.md", mode: "100644", contentBase64: b64("HELLO\n") },
    { path: "old.txt", deleted: true },
    { path: "scripts/run.sh", mode: "100755", contentBase64: b64("#!/bin/sh\necho hi\n") },
    { path: "latest", mode: "120000", contentBase64: b64("scripts/run.sh") },
  ]);

test("a first openOrUpdate uploads blobs, builds a tree on the base, commits, creates the branch and opens the PR", async () => {
  const outcome = await prs.openOrUpdate(target, firstChange());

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
  expect(github.pulls).toEqual([expect.objectContaining({ head: "factory/FAC-5", base: "main", title: "Say hello louder", body: "Turn 1", state: "open" })]);
  expect(github.writes().map((call) => `${call.method} ${call.path.replace(`/repos/${repo}`, "")}`)).toEqual([
    "POST /git/blobs",
    "POST /git/blobs",
    "POST /git/blobs",
    "POST /git/trees",
    "POST /git/commits",
    "POST /git/refs",
    "POST /pulls",
  ]);
});

test("a repeat with the same change set writes nothing and returns the same PR, even when the earlier head was never recorded", async () => {
  const first = await prs.openOrUpdate(target, firstChange());
  const writesBefore = github.writes().length;

  const reordered = changes([...firstChange().files].reverse());
  const second = await prs.openOrUpdate(target, reordered);

  expect(github.writes().length).toBe(writesBefore);
  expect(second).toEqual({ ...first, commit: "unchanged", pr: "existing" } as typeof second);
  expect(github.pulls).toHaveLength(1);
});

test("a changed change set fast-forwards the branch and keeps one PR", async () => {
  const first = await prs.openOrUpdate(target, firstChange());
  if (first.kind !== "pr") throw new Error("expected a PR");

  const next = changes([...firstChange().files, { path: "NOTES.md", mode: "100644", contentBase64: b64("turn 2\n") }]);
  const second = await prs.openOrUpdate({ ...target, title: "Turn 2 title" }, next, [first.headSha]);

  expect(second).toMatchObject({ kind: "pr", number: first.number, commit: "created", pr: "existing" });
  if (second.kind !== "pr") throw new Error("expected a PR");
  expect(github.commits.get(second.headSha)?.parents).toEqual([first.headSha]);
  expect(github.filesAt(second.headSha)["NOTES.md"]).toEqual({ mode: "100644", content: "turn 2\n" });
  expect(github.filesAt(second.headSha)["old.txt"]).toBeUndefined();
  expect(github.pulls).toHaveLength(1);
});

test("a branch whose head this factory did not record is refused before anything is written", async () => {
  const first = await prs.openOrUpdate(target, firstChange());
  if (first.kind !== "pr") throw new Error("expected a PR");
  const human = github.pushAsHuman(repo, "factory/FAC-5", { "README.md": "a reviewer's fix\n" });
  const writesBefore = github.writes().length;

  const outcome = await prs.openOrUpdate(target, changes([{ path: "README.md", mode: "100644", contentBase64: b64("mine\n") }]), [first.headSha]);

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

  expect(await prs.openOrUpdate(target, set)).toMatchObject({ kind: "refused", reason: "head_unknown" });
  expect(github.writes().length).toBe(writesBefore);
  expect(github.refs.get(`${repo}#factory/FAC-5`)).toBe(forged);
  expect(github.pulls).toEqual([]);
});

test("the factory's own commit is GitHub-verified, authored by the App's bot and committed by GitHub", async () => {
  const outcome = await prs.openOrUpdate(target, firstChange());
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
    return Response.json({ message: "Not Found" }, { status: 404 });
  };

  const pushed = await pushChanges(realGitHub, "ghs_test", {
    repo,
    baseSha: realBase,
    branch: "factory/d-zjz6mfwm",
    title: 'Add hello.txt containing "hi"',
    changes: { baseSha: realBase, files: [{ path: "hello.txt", mode: "100644", contentBase64: b64("hi\n") }], truncated: false },
    ownedHeads: [],
    botLogin: async () => "marshal-factory-9f4514[bot]",
  });

  expect(pushed).toEqual({ kind: "pushed", headSha: real.sha, commit: "unchanged" });
  expect(calls).toEqual(["GET /ref/heads/factory/d-zjz6mfwm", `GET /commits/${real.sha}`]);
});

test("an empty or truncated change set is refused without touching GitHub", async () => {
  expect(await prs.openOrUpdate(target, changes([]))).toMatchObject({ kind: "refused", reason: "empty" });
  expect(await prs.openOrUpdate(target, changes(firstChange().files, { truncated: true }))).toMatchObject({ kind: "refused", reason: "truncated" });
  expect(github.writes()).toEqual([]);
  expect(github.pulls).toEqual([]);
});

test("a change set touching .github/workflows is refused before GitHub is called, naming each workflow path", async () => {
  const set = changes([
    { path: "README.md", mode: "100644", contentBase64: b64("HELLO\n") },
    { path: ".github/workflows/test.yml", mode: "100644", contentBase64: b64("on: push\n") },
    { path: ".github/workflows/old.yml", deleted: true },
  ]);

  expect(await prs.openOrUpdate(target, set)).toEqual({
    kind: "refused",
    reason: "workflow_files",
    detail: "Workflow files: .github/workflows/test.yml, .github/workflows/old.yml",
  });
  expect(github.calls).toEqual([]);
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
    ownedHeads: [],
    botLogin: app.botLogin,
  });

  await expect(push).rejects.toThrow("without `workflows` permission");
  expect(github.refs.has(`${repo}#factory/FAC-5`)).toBe(false);
});

test("push and PR calls each mint a token for this one repo with only the permission they need", async () => {
  await prs.openOrUpdate(target, firstChange());

  expect(github.minted).toEqual([
    { installation: 1, repositories: ["marshal-factory-demo"], permissions: { contents: "write", metadata: "read" } },
    { installation: 1, repositories: ["marshal-factory-demo"], permissions: { pull_requests: "write", contents: "read", metadata: "read" } },
  ]);
});

test("the target must be a factory branch, and paths must stay inside the repo and out of .git", async () => {
  const write = (path: string) => changes([{ path, mode: "100644", contentBase64: b64("x") }]);
  await expect(prs.openOrUpdate({ ...target, head: { branch: "main" } }, firstChange())).rejects.toThrow("factory/<key>");
  await expect(prs.openOrUpdate(target, write(".git/hooks/pre-commit"))).rejects.toThrow("outside .git");
  await expect(prs.openOrUpdate(target, write("../escape"))).rejects.toThrow("inside the repo");
  await expect(prs.openOrUpdate(target, write("/etc/passwd"))).rejects.toThrow("inside the repo");
  await expect(prs.openOrUpdate(target, { ...firstChange(), baseSha: "f".repeat(40) })).rejects.toThrow("but the PR's base is");
  expect(github.calls).toEqual([]);
});

test("a PR opened by a concurrent run between the lookup and the create is found instead of duplicated", async () => {
  const fetchWithRace: typeof github.fetch = async (url, init) => {
    if (init.method === "POST" && url.endsWith("/pulls")) {
      github.pulls.push({ repo, number: 7, head: "factory/FAC-5", base: "main", title: "raced", body: "", state: "open" });
    }
    return github.fetch(url, init);
  };
  const racing = pullRequests(gitHubApp({ appId: github.appId, privateKey: github.privateKey }, { fetch: fetchWithRace }), fetchWithRace);

  expect(await racing.openOrUpdate(target, firstChange())).toMatchObject({ kind: "pr", number: 7, pr: "existing" });
  expect(github.pulls).toHaveLength(1);
});

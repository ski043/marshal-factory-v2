import { RepoFullName } from "@factory/core";
import { FakeGitHub } from "@factory/testing";
import { beforeEach, expect, test } from "bun:test";
import { SpikeRevertInput, spikeRevert } from "./spike-revert";

const repo = RepoFullName.parse("ski043/marshal-factory-demo");
const INSTALLATION = 9;
let github: FakeGitHub;

const noRetry = { attempts: 1, maxWaitMs: 0, sleep: async () => {}, now: () => Date.now() };

function mergedPull(title: string, files: string[], method: "merge" | "squash" | "rebase" | null = "squash") {
  const number = github.pulls.length + 1;
  const head = `factory/d-${number}`;
  github.pushAsHuman(repo, head, Object.fromEntries(files.map((f) => [f, `${title}\n`])), { message: `add ${title}` });
  github.pulls.push({ repo, number, head, base: "main", title, body: "", state: "open", merged: null, draft: false, mergeable: true, author: github.bot.name });
  github.files.set(number, files.map((filename) => ({ filename, additions: 1, deletions: 0 })));
  if (method) github.mergePull(number, github.bot.name, method);
  return number;
}

const spike = (number: number | number[]) => spikeRevert({ appId: github.appId, privateKey: github.privateKey }, SpikeRevertInput.parse({ number }), github.fetch, noRetry);

beforeEach(() => {
  github = new FakeGitHub();
  github.seedRepo(repo, { "README.md": "hi\n" }, INSTALLATION);
});

test("a squash-merged PR gets one revert PR over the same files, minted with contents and pull_requests write, and nothing merges", async () => {
  const number = mergedPull("Add marker", ["marker.txt", "src/a.ts"]);

  const result = await spike(number);

  expect(result.allowed).toEqual(["squash", "merge", "rebase"]);
  expect(result.byMethod).toEqual({ squash: "reverted", merge: "untested", rebase: "untested" });
  expect(result.prs).toEqual([
    {
      number,
      title: "Add marker",
      method: "squash",
      mergeSha: github.pull(number).merged?.sha ?? "",
      outcome: "created",
      revert: { number: 2, url: `https://github.com/${repo}/pull/2`, headRef: `revert-${number}-factory/d-1`, headSha: github.headOf(2) },
      files: { original: ["marker.txt", "src/a.ts"], revert: ["marker.txt", "src/a.ts"], subset: true },
    },
  ]);
  expect(github.pull(2)).toMatchObject({ title: 'Revert "Add marker" (#1)', body: expect.stringContaining(`<!-- factory:revert-spike:${repo}#1 -->`) });
  expect(github.minted.map((t) => t.permissions)).toContainEqual({ contents: "write", pull_requests: "write", metadata: "read" });
  expect(github.merges).toEqual([]);
  expect(github.writes().filter((c) => c.path !== "/graphql")).toEqual([]);
  expect(result.reads.requests).toBeGreaterThan(0);
});

test("a second run finds the revert by its marker and opens no second one", async () => {
  const number = mergedPull("Add marker", ["marker.txt"]);
  const first = await spike(number);
  const second = await spike(number);

  expect(second.prs[0]).toMatchObject({ outcome: "found", revert: first.prs[0]?.outcome === "created" ? first.prs[0].revert : null });
  expect(github.graphqlOps.filter((op) => op === "RevertPull")).toHaveLength(1);
  expect(github.pulls).toHaveLength(2);
});

test("a revert someone else opened is found by GitHub's branch, proves nothing about the App, and gets no second revert", async () => {
  const number = mergedPull("Add marker", ["marker.txt"]);
  github.refs.set(`${repo}#revert-${number}-factory/d-1`, "e".repeat(40));
  github.pulls.push({ repo, number: 2, head: `revert-${number}-factory/d-1`, base: "main", title: 'Revert "Add marker"', body: "Reverts #1", state: "open", merged: null, draft: false, mergeable: true, author: "jan" });

  const result = await spike(number);

  expect(result.prs[0]).toMatchObject({ outcome: "found_foreign", revert: { number: 2 }, author: "jan" });
  expect(result.byMethod.squash).toBe("untested");
  expect(github.graphqlOps).not.toContain("RevertPull");
});

test("a revert touching a file the original did not reads as not a subset, and a full first page reads unknown", async () => {
  const number = mergedPull("Add marker", ["marker.txt"]);
  await spike(number);
  github.files.set(2, [{ filename: "marker.txt", additions: 0, deletions: 1 }, { filename: ".github/workflows/ci.yml", additions: 1, deletions: 0 }]);
  expect((await spike(number)).prs[0]).toMatchObject({ outcome: "found", files: { subset: false } });

  const wide = mergedPull("Touch many", Array.from({ length: 100 }, (_, i) => `f${i}.txt`));
  expect((await spike(wide)).prs[0]).toMatchObject({ outcome: "created", files: { subset: null } });
});

test("GitHub's refusal of the mutation is recorded verbatim per method", async () => {
  const number = mergedPull("Add marker", ["marker.txt"]);
  github.revertRefusal = { type: "FORBIDDEN", message: "Resource not accessible by integration" };

  const result = await spike(number);

  expect(result.prs[0]).toMatchObject({ outcome: "refused", messages: ["FORBIDDEN: Resource not accessible by integration"] });
  expect(result.byMethod.squash).toBe("refused");
  expect(github.pulls).toHaveLength(1);
});

test("an installation without contents write records the refused revert grant", async () => {
  const number = mergedPull("Add marker", ["marker.txt"]);
  github.installationPermissions.set(INSTALLATION, { contents: "read", pull_requests: "write", metadata: "read" });

  const result = await spike(number);

  expect(result.prs[0]).toMatchObject({ outcome: "refused", messages: [expect.stringContaining("cannot grant revert (needs contents)")] });
  expect(github.graphqlOps).not.toContain("RevertPull");
});

test("one PR per merge method covers every allowed method, and a disallowed method reads not_allowed", async () => {
  const merge = mergedPull("Merge one", ["a.txt"], "merge");
  const squash = mergedPull("Squash one", ["b.txt"], "squash");
  const rebase = mergedPull("Rebase one", ["c.txt"], "rebase");
  github.mergeMethods.rebase = false;

  const result = await spike([merge, squash, rebase]);

  expect(result.prs.map((pr) => [pr.number, pr.method, pr.outcome])).toEqual([
    [merge, "merge", "created"],
    [squash, "squash", "created"],
    [rebase, "rebase", "created"],
  ]);
  expect(result.byMethod).toEqual({ squash: "reverted", merge: "reverted", rebase: "not_allowed" });
});

test("a squash that kept the head commit's message still reads squash by its author date", async () => {
  github.squashKeepsHeadMessage = true;
  const number = mergedPull("Add marker", ["marker.txt"], "squash");

  expect((await spike(number)).prs[0]).toMatchObject({ method: "squash", outcome: "created" });
});

test("an open PR reads not_merged and is not reverted", async () => {
  const number = mergedPull("Still open", ["a.txt"], null);

  const result = await spike(number);

  expect(result.prs[0]).toMatchObject({ outcome: "not_merged", method: null, mergeSha: null });
  expect(github.graphqlOps).toEqual(["RevertTarget"]);
});

test("a GraphQL rate limit is an outage and fails the task instead of reading as a refusal", async () => {
  const number = mergedPull("Add marker", ["marker.txt"]);
  github.revertRefusal = { type: "RATE_LIMITED", message: "API rate limit exceeded for installation ID 9." };

  await expect(spike(number)).rejects.toThrow("RATE_LIMITED");
});

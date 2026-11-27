import { RepoFullName } from "@factory/core";
import { gitHubApp } from "@factory/github";
import { FakeGitHub } from "@factory/testing";
import { expect, test } from "bun:test";
import { observePrOps } from "./observe-pr";

const repo = RepoFullName.parse("ski043/marshal-factory-demo");

test("observePr records how the checksRead mint fails and still reads the PR", async () => {
  const github = new FakeGitHub();
  github.seedRepo(repo, { "README.md": "hi\n" }, 5);
  github.refs.set(`${repo}#factory/d-1`, "f".repeat(40));
  github.pulls.push({ repo, number: 3, head: "factory/d-1", base: "main", title: "t", body: "", state: "open", merged: null, draft: false, mergeable: true, author: github.bot.name });
  github.installationPermissions.set(5, { contents: "write", pull_requests: "write", checks: "read", metadata: "read" });

  const result = await observePrOps(gitHubApp({ appId: github.appId, privateKey: github.privateKey }, { fetch: github.fetch }), { repo, number: 3 }, github.fetch);

  expect(result.observation).toMatchObject({ number: 3, state: "open", headSha: "f".repeat(40), checks: { kind: "missing_permission", grant: "checksRead", needs: ["statuses"] } });
  expect(result.grants).toEqual({
    prRead: { minted: true },
    checksRead: { minted: false, needs: ["statuses"], detail: expect.stringContaining("not granted to this installation") },
    logs: { minted: false, needs: ["actions"], detail: expect.stringContaining("not granted") },
  });
  expect(result.app.permissions).toMatchObject({ statuses: "read", actions: "read" });
});

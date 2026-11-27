import { RepoFullName } from "@factory/core";
import { FakeGitHub } from "@factory/testing";
import { beforeEach, expect, test } from "bun:test";
import { cloneAccess, gitHubApp, GrantMissing, HookMissing } from "./app";

const repo = RepoFullName.parse("ski043/marshal-factory-demo");
let github: FakeGitHub;

beforeEach(() => {
  github = new FakeGitHub();
  github.seedRepo(repo, { "README.md": "hello\n" }, 77);
});

const app = (fetchFn = github.fetch) => gitHubApp({ appId: github.appId, privateKey: github.privateKey }, { fetch: fetchFn });

test("clone access is a read-only token for that one repo, kept out of the clone URL", async () => {
  const access = await cloneAccess(app(), repo);

  expect(github.minted).toEqual([{ installation: 77, repositories: ["marshal-factory-demo"], permissions: { contents: "read", metadata: "read" } }]);
  expect(access.cloneUrl).toBe(`https://github.com/${repo}.git`);
  expect(access.expiresAt.getTime()).toBeGreaterThan(Date.now());
});

test("a revoked clone token reads nothing", async () => {
  const { token } = await cloneAccess(app(), repo);
  await app().revoke(token);
  const read = await github.fetch(`https://api.github.com/repos/${repo}/git/ref/heads/main`, { headers: { authorization: `token ${token}` } });
  expect(read.status).toBe(401);
});

test("the clone token can read the repo's git data but not write it", async () => {
  const { token } = await cloneAccess(app(), repo);
  const headers = { authorization: `token ${token}` };
  const read = await github.fetch(`https://api.github.com/repos/${repo}/git/ref/heads/main`, { headers });
  const write = await github.fetch(`https://api.github.com/repos/${repo}/git/blobs`, { method: "POST", headers, body: JSON.stringify({ content: "x" }) });

  expect(read.status).toBe(200);
  expect(write.status).toBe(403);
});

test.each(["clone", "pullRequests"] as const)("a %s token GitHub grants wider than the call asked for is refused", async (grant) => {
  const widening: typeof github.fetch = async (url, init) => {
    const response = await github.fetch(url, init);
    if (!url.endsWith("/access_tokens")) return response;
    const body = (await response.json()) as { permissions: Record<string, string> };
    return Response.json({ ...body, permissions: { ...body.permissions, workflows: "write" } }, { status: response.status });
  };

  await expect(app(widening).token(repo, grant)).rejects.toThrow(`for the ${grant} grant`);
});

test("a repo the App is not installed on fails with GitHub's 404", async () => {
  await expect(cloneAccess(app(), RepoFullName.parse("someone/else"))).rejects.toThrow("returned 404");
});

test("installations lists what the App is installed on, signed with the App's key", async () => {
  expect(await app().installations()).toEqual([{ id: 77, account: { login: "ski043" }, permissions: github.appPermissions, events: [] }]);
  const forged = gitHubApp({ appId: github.appId, privateKey: new FakeGitHub().privateKey }, { fetch: github.fetch });
  await expect(forged.installations()).rejects.toThrow("returned 401");
});

test("an installation holding an admin permission the factory never asks for still resolves and lists", async () => {
  github.installationPermissions.set(77, { ...github.appPermissions, organization_custom_properties: "admin" });
  expect(await app().installationId(repo)).toBe(77);
  expect((await app().installations())[0]?.permissions).toMatchObject({ organization_custom_properties: "admin" });
});

test("a 422 on the mint while the installation holds every permission of the grant is GitHub's error, not a missing permission", async () => {
  const refusing: typeof github.fetch = async (url, init) =>
    url.endsWith("/access_tokens") ? Response.json({ message: "Validation Failed", errors: [{ code: "custom", message: "repositories are invalid" }] }, { status: 422 }) : github.fetch(url, init);
  const minted = app(refusing).token(repo, "checksRead");
  await expect(minted).rejects.toThrow("returned 422");
  await expect(minted).rejects.not.toBeInstanceOf(GrantMissing);
  github.installationPermissions.set(77, { contents: "write", pull_requests: "write", checks: "read", metadata: "read" });
  await expect(app(refusing).token(repo, "checksRead")).rejects.toMatchObject({ name: "GrantMissing", needs: ["statuses"] });
});

test("an App whose settings hold no webhook URL reads as no hook, and an update of it is HookMissing", async () => {
  expect(await app().hook()).toBeNull();
  await expect(app().setHook({ url: "https://factory.test/api/github/webhook", secret: "s" })).rejects.toBeInstanceOf(HookMissing);
  github.hookConfig = { url: "https://factory.test/api/github/webhook", content_type: "form", secret: null, insecure_ssl: "0" };
  expect(await app().setHook({ url: "https://factory.test/api/github/webhook", secret: "s" })).toEqual({ url: "https://factory.test/api/github/webhook", content_type: "json" });
  expect(await app().hook()).toEqual({ url: "https://factory.test/api/github/webhook", content_type: "json" });
});

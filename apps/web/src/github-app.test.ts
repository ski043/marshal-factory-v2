import type { GitHubAppInfo, GitHubAppSecrets } from "@factory/db";
import { convertManifest } from "@factory/github";
import { FakeGitHub } from "@factory/testing";
import { createDatabase, type Database } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { completeManifest, consumeStateNonce, issueStateNonce, type ManifestDeps, manifestState, manifestStateNonce } from "./github-app";

const secret = "better-auth-secret-for-tests-0123456789";
const now = 1_800_000_000_000;

test("a manifest state is valid only for the session that issued it, unaltered and within the hour", () => {
  const state = manifestState(secret, "session-a", now, "nonce-1");

  expect(manifestStateNonce(secret, "session-a", state, now + 59 * 60_000)).toBe("nonce-1");
  expect(manifestStateNonce(secret, "session-b", state, now)).toBeNull();
  expect(manifestStateNonce(secret, "session-a", state, now + 61 * 60_000)).toBeNull();
  expect(manifestStateNonce("another-secret-0123456789-0123456789", "session-a", state, now)).toBeNull();
  expect(manifestStateNonce(secret, "session-a", state.replace(/.$/, (c) => (c === "A" ? "B" : "A")), now)).toBeNull();
  expect(manifestStateNonce(secret, "session-a", state.replace("nonce-1", "nonce-2"), now)).toBeNull();
  expect(manifestStateNonce(secret, "session-a", `${now + 3_600_000 * 24}.${state.split(".").slice(1).join(".")}`, now)).toBeNull();
  expect(manifestStateNonce(secret, "session-a", null, now)).toBeNull();
});

describeDb("the manifest state nonce", () => {
  let database: TestDatabase;
  let pg: Database;
  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 4);
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  test("is consumed by the first callback only, even when two arrive at once", async () => {
    const nonce = await issueStateNonce(pg.db, now);
    const results = await Promise.all([consumeStateNonce(pg.db, nonce, now), consumeStateNonce(pg.db, nonce, now)]);
    expect(results.sort()).toEqual([false, true]);
    expect(await consumeStateNonce(pg.db, nonce, now)).toBe(false);
  });

  test("is refused once its hour is over, and a nonce it never issued is refused", async () => {
    const nonce = await issueStateNonce(pg.db, now);
    expect(await consumeStateNonce(pg.db, nonce, now + 61 * 60_000)).toBe(false);
    expect(await consumeStateNonce(pg.db, "never-issued", now)).toBe(false);
  });
});

let github: FakeGitHub;
let stored: GitHubAppInfo | null;
let saves: GitHubAppSecrets[];
let deps: ManifestDeps;

beforeEach(() => {
  github = new FakeGitHub();
  stored = null;
  saves = [];
  deps = {
    stored: async () => stored,
    convert: (code) => convertManifest(code, github.fetch),
    save: async (app, secrets) => {
      saves.push(secrets);
      if (stored) return { kind: "already_stored", app: stored };
      stored = { ...app, createdAt: new Date(now) };
      return { kind: "saved", app: stored };
    },
  };
  github.manifestCodes.set("code-1", {
    id: 9001,
    slug: "marshal-factory-a1b2c3",
    html_url: "https://github.com/apps/marshal-factory-a1b2c3",
    owner: { login: "ski043" },
    client_id: "Iv23li",
    client_secret: "client-secret",
    webhook_secret: null,
    pem: github.privateKey,
  });
});

test("a callback with a wrong state is refused before GitHub is called or anything is saved", async () => {
  expect(await completeManifest(deps, { code: "code-1", stateValid: false, owner: "ski043" })).toEqual({ kind: "refused", reason: "bad_state" });
  expect(github.calls).toEqual([]);
  expect(saves).toEqual([]);
});

test("the first callback converts the code and saves the App with its private key", async () => {
  const outcome = await completeManifest(deps, { code: "code-1", stateValid: true, owner: "Ski043" });

  expect(outcome).toMatchObject({ kind: "saved", app: { appId: 9001, slug: "marshal-factory-a1b2c3", ownerLogin: "ski043", clientId: "Iv23li" } });
  expect(github.calls).toEqual([{ method: "POST", path: "/app-manifests/code-1/conversions" }]);
  expect(saves).toEqual([{ clientSecret: "client-secret", webhookSecret: null, privateKey: github.privateKey }]);
});

test("a reload with the used code shows the stored App without converting again", async () => {
  await completeManifest(deps, { code: "code-1", stateValid: true, owner: "Ski043" });
  const reload = await completeManifest(deps, { code: "code-1", stateValid: true, owner: "Ski043" });

  expect(reload).toMatchObject({ kind: "already_stored", app: { appId: 9001 } });
  expect(github.calls).toHaveLength(1);
  expect(saves).toHaveLength(1);
});

test("a concurrent callback whose conversion fails because the other one used the code shows the App the other one saved", async () => {
  const slow: ManifestDeps = {
    ...deps,
    convert: async (code) => {
      await completeManifest(deps, { code, stateValid: true, owner: "Ski043" });
      return deps.convert(code);
    },
  };

  expect(await completeManifest(slow, { code: "code-1", stateValid: true, owner: "Ski043" })).toMatchObject({ kind: "already_stored", app: { appId: 9001 } });
  expect(saves).toHaveLength(1);
});

test("an expired or unknown code with no stored App is refused", async () => {
  expect(await completeManifest(deps, { code: "code-unknown", stateValid: true, owner: "Ski043" })).toEqual({ kind: "refused", reason: "code_rejected" });
  expect(await completeManifest(deps, { code: null, stateValid: true, owner: "Ski043" })).toEqual({ kind: "refused", reason: "missing_code" });
  expect(saves).toEqual([]);
});

test("an App created under another account than the signed-in owner is refused and not saved", async () => {
  expect(await completeManifest(deps, { code: "code-1", stateValid: true, owner: "octocat" })).toEqual({ kind: "refused", reason: "wrong_owner" });
  expect(saves).toEqual([]);
  expect(stored).toBeNull();
});

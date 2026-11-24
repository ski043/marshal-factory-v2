import type { GitHubAppInfo, GitHubAppSecrets } from "@factory/db";
import { convertManifest } from "@factory/github";
import { FakeGitHub } from "@factory/testing";
import { beforeEach, expect, test } from "bun:test";
import { completeManifest, isManifestState, type ManifestDeps, manifestState } from "./github-app";

const secret = "better-auth-secret-for-tests-0123456789";
const now = 1_800_000_000_000;

test("a manifest state is valid only for the session that issued it, unaltered and within the hour", () => {
  const state = manifestState(secret, "session-a", now);

  expect(isManifestState(secret, "session-a", state, now + 59 * 60_000)).toBe(true);
  expect(isManifestState(secret, "session-b", state, now)).toBe(false);
  expect(isManifestState(secret, "session-a", state, now + 61 * 60_000)).toBe(false);
  expect(isManifestState("another-secret-0123456789-0123456789", "session-a", state, now)).toBe(false);
  expect(isManifestState(secret, "session-a", state.replace(/.$/, (c) => (c === "A" ? "B" : "A")), now)).toBe(false);
  expect(isManifestState(secret, "session-a", `${now + 3_600_000 * 24}.${state.split(".")[1]}`, now)).toBe(false);
  expect(isManifestState(secret, "session-a", null, now)).toBe(false);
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
  expect(await completeManifest(deps, { code: "code-1", stateValid: false })).toEqual({ kind: "refused", reason: "bad_state" });
  expect(github.calls).toEqual([]);
  expect(saves).toEqual([]);
});

test("the first callback converts the code and saves the App with its private key", async () => {
  const outcome = await completeManifest(deps, { code: "code-1", stateValid: true });

  expect(outcome).toMatchObject({ kind: "saved", app: { appId: 9001, slug: "marshal-factory-a1b2c3", ownerLogin: "ski043", clientId: "Iv23li" } });
  expect(github.calls).toEqual([{ method: "POST", path: "/app-manifests/code-1/conversions" }]);
  expect(saves).toEqual([{ clientSecret: "client-secret", webhookSecret: null, privateKey: github.privateKey }]);
});

test("a reload with the used code shows the stored App without converting again", async () => {
  await completeManifest(deps, { code: "code-1", stateValid: true });
  const reload = await completeManifest(deps, { code: "code-1", stateValid: true });

  expect(reload).toMatchObject({ kind: "already_stored", app: { appId: 9001 } });
  expect(github.calls).toHaveLength(1);
  expect(saves).toHaveLength(1);
});

test("a concurrent callback whose conversion fails because the other one used the code shows the App the other one saved", async () => {
  const slow: ManifestDeps = {
    ...deps,
    convert: async (code) => {
      await completeManifest(deps, { code, stateValid: true });
      return deps.convert(code);
    },
  };

  expect(await completeManifest(slow, { code: "code-1", stateValid: true })).toMatchObject({ kind: "already_stored", app: { appId: 9001 } });
  expect(saves).toHaveLength(1);
});

test("an expired or unknown code with no stored App is refused", async () => {
  expect(await completeManifest(deps, { code: "code-unknown", stateValid: true })).toEqual({ kind: "refused", reason: "code_rejected" });
  expect(await completeManifest(deps, { code: null, stateValid: true })).toEqual({ kind: "refused", reason: "missing_code" });
  expect(saves).toEqual([]);
});

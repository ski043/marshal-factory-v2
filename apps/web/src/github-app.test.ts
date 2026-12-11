import type { GitHubAppInfo, GitHubAppSecrets } from "@factory/db";
import { convertManifest } from "@factory/github";
import { FakeGitHub } from "@factory/testing";
import { beforeEach, expect, test } from "bun:test";
import { completeManifest, type ManifestDeps } from "./github-app";

const now = 1_800_000_000_000;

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

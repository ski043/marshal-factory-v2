import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { gitHubAppCredentials, saveGitHubApp, storedGitHubApp } from "./github-app";
import { migrate } from "./migrate";
import { createDatabase, type Database } from "./pool";
import { githubApp } from "./schema";
import { seal, sealingKeyFrom, unseal } from "./sealed";

const key = sealingKeyFrom(randomBytes(32).toString("base64"));
const app = (appId: number) => ({ appId, slug: `marshal-factory-${appId}`, htmlUrl: `https://github.com/apps/marshal-factory-${appId}`, ownerLogin: "ski043", clientId: `Iv1.${appId}` });
const secrets = { clientSecret: "client-secret", webhookSecret: null, privateKey: "-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----\n" };

test("a sealed value opens only with its key and its purpose", () => {
  const sealed = seal(key, "a", "secret");
  expect(sealed).not.toContain("secret");
  expect(unseal(key, "a", sealed)).toBe("secret");
  expect(() => unseal(key, "b", sealed)).toThrow();
  expect(() => unseal(sealingKeyFrom(randomBytes(32).toString("base64")), "a", sealed)).toThrow();
  expect(() => sealingKeyFrom("short")).toThrow("FACTORY_ENCRYPTION_KEY");
});

describeDb("the stored GitHub App on Postgres", () => {
  let database: TestDatabase;
  let pg: Database;

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 2);
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  test("the first saved App stays, its secrets are sealed at rest, and its credentials open with the key", async () => {
    expect(await storedGitHubApp(pg.db)).toBeNull();
    expect(await gitHubAppCredentials(pg.db, key)).toBeNull();

    const first = await saveGitHubApp(pg.db, key, app(1), secrets);
    const second = await saveGitHubApp(pg.db, key, app(2), { ...secrets, privateKey: "other" });

    expect(first).toMatchObject({ kind: "saved", app: app(1) });
    expect(second).toEqual({ kind: "already_stored", app: first.app });
    const [row] = await pg.db.select({ secrets: githubApp.secrets }).from(githubApp);
    expect(row?.secrets).not.toContain("PRIVATE KEY");
    expect(row?.secrets).not.toContain("client-secret");
    expect(await gitHubAppCredentials(pg.db, key)).toEqual({ appId: "1", privateKey: secrets.privateKey });
  });
});

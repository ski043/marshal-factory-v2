import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { gitHubAppCredentials, resealGitHubApp, saveGitHubApp, setWebhookSecret, storedGitHubApp, webhookSecret } from "./github-app";
import { migrate } from "./migrate";
import { createDatabase, type Database } from "./pool";
import { githubApp } from "./schema";
import { sealingKeysFrom } from "./sealed";

const OLD_KEY = "old-format-test-key-0123456789abcdef";
const SECRETS_SEALED_BY_V1 =
  "v1.eq7w2hJHHyyQFRjN8aMQC8zQitW6GGEM5AaOJnvKY8hQ8c4WRqrO-3TLX8-6bzHwDGLkseQki9RDTrJqO3PovNKW4dlDBL5v7wXzN_fkpbxwwHCX-uG63npRgQlHOij7GzZR2428e1M4UP_4_H2FZci_qNqWH1jp-TXxtm69oEsnSosfYjmVv96Nm832T7bOSBruTowTI0VVlawhFZf72KzpCnxFig";
const key = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: randomBytes(32).toString("base64") });
const app = (appId: number) => ({ appId, slug: `marshal-factory-${appId}`, htmlUrl: `https://github.com/apps/marshal-factory-${appId}`, ownerLogin: "ski043", clientId: `Iv1.${appId}` });
const secrets = { clientSecret: "client-secret", webhookSecret: null, privateKey: "-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----\n" };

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

  test("reseal moves a v1 row onto the new key, after which the previous key can go", async () => {
    await pg.db.delete(githubApp);
    await pg.db.insert(githubApp).values({ ...app(3), secrets: SECRETS_SEALED_BY_V1 });
    const newKey = randomBytes(32).toString("base64");
    const rotated = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: newKey, FACTORY_ENCRYPTION_KEY_PREVIOUS: OLD_KEY });
    const newOnly = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: newKey });

    await expect(gitHubAppCredentials(pg.db, newOnly)).rejects.toThrow();
    expect(await resealGitHubApp(pg.db, rotated)).toBe("resealed");
    expect(await resealGitHubApp(pg.db, rotated)).toBe("current");
    const [row] = await pg.db.select({ secrets: githubApp.secrets }).from(githubApp);
    expect(row?.secrets).toStartWith(`v2.${newOnly.current.id}.`);
    expect(await gitHubAppCredentials(pg.db, newOnly)).toEqual({ appId: "3", privateKey: secrets.privateKey });
  });

  test("the webhook secret is sealed, and setting it keeps the rest of the row", async () => {
    await pg.db.delete(githubApp);
    await expect(setWebhookSecret(pg.db, key, "nope")).rejects.toThrow(/no GitHub App/);
    expect(await webhookSecret(pg.db, key)).toBeNull();
    await saveGitHubApp(pg.db, key, app(4), secrets);
    expect(await webhookSecret(pg.db, key), "a manifest conversion without a webhook stores none").toBeNull();

    await setWebhookSecret(pg.db, key, "f".repeat(64));
    expect(await webhookSecret(pg.db, key)).toBe("f".repeat(64));
    const [row] = await pg.db.select({ secrets: githubApp.secrets }).from(githubApp);
    expect(row?.secrets).not.toContain("f".repeat(64));
    expect(await gitHubAppCredentials(pg.db, key)).toEqual({ appId: "4", privateKey: secrets.privateKey });
    expect(await storedGitHubApp(pg.db)).toMatchObject(app(4));
  });
});

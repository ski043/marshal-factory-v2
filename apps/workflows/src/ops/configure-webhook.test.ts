import { createDatabase, type Database, saveGitHubApp, sealingKeysFrom, webhookSecret } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { describeDb, FakeGitHub, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { configureWebhook } from "./configure-webhook";

const keys = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: randomBytes(32).toString("base64") });

describeDb("configureWebhook", () => {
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

  test("seals a new secret, points the App's hook at the factory with it, and reports the URL GitHub stored", async () => {
    const github = new FakeGitHub();
    const deps = { db: pg.db, keys, publicUrl: "https://factory-web.onrender.com/ignored/path", fetch: github.fetch };
    await expect(configureWebhook(deps)).rejects.toThrow(/no GitHub App/);
    expect(github.writes(), "nothing reaches GitHub without an App").toEqual([]);

    await saveGitHubApp(pg.db, keys, { appId: Number(github.appId), slug: github.slug, htmlUrl: "https://github.com/apps/x", ownerLogin: "ski043", clientId: "Iv1.x" }, { clientSecret: "c", webhookSecret: null, privateKey: github.privateKey });
    const first = await configureWebhook(deps);
    expect(first).toEqual({ hook: { url: "https://factory-web.onrender.com/api/github/webhook", content_type: "json" } });
    const stored = await webhookSecret(pg.db, keys);
    expect(stored).toMatch(/^[0-9a-f]{64}$/);
    expect(github.hookConfig).toEqual({ url: "https://factory-web.onrender.com/api/github/webhook", content_type: "json", secret: stored, insecure_ssl: "0" });

    await configureWebhook(deps);
    expect(await webhookSecret(pg.db, keys), "each press rotates the secret").not.toBe(stored);
    expect(github.hookConfig?.secret).toBe(await webhookSecret(pg.db, keys));
  });
});

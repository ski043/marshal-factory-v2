import { actorOf } from "@factory/core";
import { createDatabase, type Database, saveSourceConnection, type SealingKeys, sealingKeysFrom, sourceConfig, sourceInbound } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { LinearError } from "@factory/sources/link";
import { describeDb, FakeLinear, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { connectLinear, type ConnectLinearDeps, linearWebhookUrl } from "./connect-linear";

const PUBLIC_URL = "https://factory-web.onrender.com";
const OWNER = actorOf("owner1");

describeDb("connectLinear", () => {
  let database: TestDatabase;
  let pg: Database;
  let keys: SealingKeys;
  let linear: FakeLinear;

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 3);
    keys = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: randomBytes(32).toString("base64") });
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  async function saved(apiKey: string) {
    const { updatedAt } = await saveSourceConnection(
      pg.db,
      keys,
      "linear",
      {
        config: { organizationId: null, organizationName: null, urlKey: null, webhookId: null, defaultRepo: null, oauthClientId: null },
        inbound: { webhookSecret: null, oauthClientSecret: null },
        outbound: { apiKey },
        state: "connecting",
      },
      OWNER,
    );
    return { savedAt: updatedAt.toISOString() };
  }

  beforeEach(() => {
    linear = new FakeLinear();
  });
  const deps = (): ConnectLinearDeps => ({ db: pg.db, keys, publicUrl: PUBLIC_URL, fetch: linear.fetch });

  test("a good key connects: one webhook at this factory with the stored secret, the labels, and the workspace in the config", async () => {
    const result = await connectLinear(deps(), await saved(linear.apiKey));
    const hooks = [...linear.webhooks.values()];
    expect(hooks).toEqual([expect.objectContaining({ url: linearWebhookUrl(PUBLIC_URL), allPublicTeams: true, resourceTypes: ["Issue", "Comment"] })]);
    expect(result).toEqual({ kind: "connected", organization: "Acme", webhookId: hooks[0]!.id });
    expect((await sourceInbound(pg.db, keys, "linear"))?.webhookSecret).toBe(hooks[0]!.secret);
    expect(await sourceConfig(pg.db, "linear")).toMatchObject({ state: "connected", config: { organizationId: linear.organization.id, organizationName: "Acme", urlKey: "acme", webhookId: hooks[0]!.id } });
    const labels = [...linear.labels.values()];
    expect(labels.map((l) => [l.name, l.isGroup]).sort()).toEqual([
      ["Repository", true],
      ["factory", false],
      ["factory-failed", false],
    ]);
  });

  test("a retry converges: the same webhook gets a fresh secret that matches the stored one, and no label is made twice", async () => {
    const input = await saved(linear.apiKey);
    await connectLinear(deps(), input);
    await connectLinear(deps(), input);
    const hooks = [...linear.webhooks.values()];
    expect(hooks).toHaveLength(1);
    expect((await sourceInbound(pg.db, keys, "linear"))?.webhookSecret).toBe(hooks[0]!.secret);
    expect(linear.calls.filter((c) => c.operation === "IssueLabelCreate")).toHaveLength(3);
  });

  test("labels the workspace already has are kept, whatever their case", async () => {
    linear.labelNamed("Factory");
    await connectLinear(deps(), await saved(linear.apiKey));
    expect([...linear.labels.values()].filter((l) => l.name.toLowerCase() === "factory")).toHaveLength(1);
  });

  test("a key Linear refuses fails the connection with the reason the page shows", async () => {
    expect(await connectLinear(deps(), await saved("lin_api_wrong"))).toMatchObject({ kind: "failed", detail: expect.stringContaining("Linear refused the API key") });
    expect(await sourceConfig(pg.db, "linear")).toMatchObject({ state: "failed", detail: expect.stringContaining("Linear refused the API key") });
    expect(linear.webhooks.size).toBe(0);
  });

  test("a refused webhook create leaves the stored secret as it was", async () => {
    const input = await saved(linear.apiKey);
    linear.scripted.set("WebhookCreate", [{ status: 200, body: { errors: [{ message: "url is not reachable", extensions: { code: "INVALID_INPUT" } }] } }]);
    expect(await connectLinear(deps(), input)).toMatchObject({ kind: "failed", detail: "Linear refused the setup: url is not reachable" });
    expect((await sourceInbound(pg.db, keys, "linear"))?.webhookSecret).toBeNull();
  });

  test("an outage marks the connection failed and throws, so Render retries the run", async () => {
    const input = await saved(linear.apiKey);
    const down = { status: 503, body: {} };
    linear.scripted.set("Viewer", [down, down, down]);
    await expect(connectLinear({ ...deps(), fetch: linear.fetch }, input)).rejects.toBeInstanceOf(LinearError);
    expect(await sourceConfig(pg.db, "linear")).toMatchObject({ state: "failed", detail: expect.stringContaining("Linear could not be reached") });
    expect(await connectLinear(deps(), input)).toMatchObject({ kind: "connected" });
  });
});

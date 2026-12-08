import { actorOf, linearActor, RepoFullName } from "@factory/core";
import { claimJob, createDatabase, type Database, saveSourceConnection, type SealingKeys, schema, sealingKeysFrom, seedRepo, sourceConfig, sourceInbound, sourceOutbound } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { LinearError } from "@factory/sources/link";
import { describeDb, FakeLinear, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { randomBytes } from "node:crypto";
import { connectLinear, type ConnectLinearDeps, linearWebhookUrl } from "./connect-linear";

const PUBLIC_URL = "https://factory-web.onrender.com";
const OWNER = actorOf("owner1");
const repo = RepoFullName.parse("acme/web");

describeDb("connectLinear", () => {
  let database: TestDatabase;
  let pg: Database;
  let keys: SealingKeys;
  let linear: FakeLinear;

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 3);
    keys = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: randomBytes(32).toString("base64") });
    await seedRepo(pg.db, repo);
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });
  beforeEach(async () => {
    linear = new FakeLinear();
    await pg.db.delete(schema.sourceConnections);
  });

  async function saved(apiKey: string, over: { organizationId?: string; webhookSecret?: string } = {}) {
    const { updatedAt } = await saveSourceConnection(
      pg.db,
      keys,
      "linear",
      {
        config: { organizationId: over.organizationId ?? null, organizationName: null, urlKey: null, webhookId: null, defaultRepo: null, oauthClientId: null },
        inbound: { webhookSecret: over.webhookSecret ?? null, oauthClientSecret: null },
        outbound: { apiKey },
        state: "connecting",
      },
      OWNER,
    );
    return { savedAt: updatedAt.toISOString() };
  }

  const deps = (fetch = linear.fetch): ConnectLinearDeps => ({ db: pg.db, keys, publicUrl: PUBLIC_URL, fetch });
  const storedSecret = async () => (await sourceInbound(pg.db, keys, "linear"))?.webhookSecret;
  const answerLost = (operation: string) => async (input: string | URL | Request, init?: RequestInit) => {
    const reply = await linear.fetch(input, init);
    return JSON.parse(String(init?.body)).operationName === operation ? new Response("bad gateway", { status: 502 }) : reply;
  };

  test("a good key connects: one webhook at this factory with the stored secret, the labels, and the workspace and webhook URL in the config", async () => {
    const result = await connectLinear(deps(), await saved(linear.apiKey));
    const hooks = [...linear.webhooks.values()];
    expect(hooks).toEqual([expect.objectContaining({ url: linearWebhookUrl(PUBLIC_URL), allPublicTeams: true, resourceTypes: ["Issue", "Comment"] })]);
    expect(result).toEqual({ kind: "connected", organization: "Acme", webhookId: hooks[0]!.id });
    expect(await storedSecret()).toBe(hooks[0]!.secret);
    expect(await sourceConfig(pg.db, "linear")).toMatchObject({
      state: "connected",
      detail: null,
      config: { organizationId: linear.organization.id, organizationName: "Acme", urlKey: "acme", webhookId: hooks[0]!.id, webhookUrl: linearWebhookUrl(PUBLIC_URL) },
    });
    expect([...linear.labels.values()].map((l) => [l.name, l.isGroup]).sort()).toEqual([
      ["Repository", true],
      ["factory", false],
      ["factory-failed", false],
    ]);
  });

  test("a retry converges: the webhook keeps the stored secret, and no label is made twice", async () => {
    const input = await saved(linear.apiKey);
    await connectLinear(deps(), input);
    const first = await storedSecret();
    await connectLinear(deps(), input);
    expect([...linear.webhooks.values()].map((h) => h.secret)).toEqual([first!]);
    expect(await storedSecret()).toBe(first);
    expect(linear.calls.filter((c) => c.operation === "IssueLabelCreate")).toHaveLength(3);
  });

  test("a stored secret is published as it is instead of a new one, so deliveries in flight still verify", async () => {
    await connectLinear(deps(), await saved(linear.apiKey, { webhookSecret: "kept-secret" }));
    expect([...linear.webhooks.values()].map((h) => h.secret)).toEqual(["kept-secret"]);
  });

  test("a run a newer save superseded writes nothing: no failed state over the newer connection, and the newer key stays", async () => {
    const stale = await saved("lin_api_wrong");
    await Bun.sleep(2);
    const fresh = await saved(linear.apiKey);
    expect(await connectLinear(deps(), fresh)).toMatchObject({ kind: "connected" });
    expect(await connectLinear(deps(), stale)).toEqual({ kind: "superseded" });
    expect(await sourceConfig(pg.db, "linear")).toMatchObject({ state: "connected", detail: null });
    expect(await sourceOutbound(pg.db, keys, "linear")).toEqual({ apiKey: linear.apiKey });
  });

  test("a create whose answer was lost is not sent again; the retried run finds the webhook by its URL", async () => {
    const input = await saved(linear.apiKey);
    await expect(connectLinear(deps(answerLost("WebhookCreate")), input)).rejects.toMatchObject({ kind: "outage" });
    expect(linear.calls.filter((c) => c.operation === "WebhookCreate")).toHaveLength(1);
    expect(await sourceConfig(pg.db, "linear"), "an outage Render retries does not fail the connection").toMatchObject({ state: "connecting", detail: null });
    expect(await connectLinear(deps(), input)).toMatchObject({ kind: "connected" });
    expect([...linear.webhooks.values()].map((h) => h.secret)).toEqual([(await storedSecret())!]);
  });

  test("more than one webhook at the factory's URL is reported, and each carries the secret", async () => {
    for (const id of ["wh-a", "wh-b"]) linear.webhooks.set(id, { id, url: linearWebhookUrl(PUBLIC_URL), secret: "old", label: "Marshal Factory", allPublicTeams: true, resourceTypes: ["Issue"], enabled: true });
    expect(await connectLinear(deps(), await saved(linear.apiKey))).toMatchObject({ kind: "connected" });
    expect(await sourceConfig(pg.db, "linear")).toMatchObject({ state: "connected", detail: expect.stringContaining("Linear has 2 webhooks for") });
    expect([...linear.webhooks.values()].map((h) => h.secret)).toEqual([(await storedSecret())!, (await storedSecret())!]);
  });

  test("labels the workspace already has are kept whatever their case; a create whose answer was lost finds its label", async () => {
    linear.labelNamed("Factory");
    await connectLinear(deps(answerLost("IssueLabelCreate")), await saved(linear.apiKey));
    expect([...linear.labels.values()].map((l) => l.name).sort()).toEqual(["Factory", "Repository", "factory-failed"]);
    expect(await sourceConfig(pg.db, "linear")).toMatchObject({ state: "connected" });
  });

  test("an archived factory label fails the connection with how to restore it", async () => {
    linear.labelNamed("factory").archivedAt = new Date().toISOString();
    expect(await connectLinear(deps(), await saved(linear.apiKey))).toMatchObject({ kind: "failed", detail: expect.stringContaining("the factory label is archived in Linear") });
  });

  test("a key from another workspace is refused while that workspace's jobs are open, and accepted once none are", async () => {
    const before = crypto.randomUUID();
    const claimed = await claimJob(pg.db, { source: "linear", externalId: crypto.randomUUID(), task: "Fix it", repo, claimedBy: linearActor(crypto.randomUUID(), "Alice"), harness: "claude", model: null }, 1_000);
    expect(await connectLinear(deps(), await saved(linear.apiKey, { organizationId: before }))).toMatchObject({ kind: "failed", detail: expect.stringContaining("This key belongs to the Acme workspace") });
    expect(linear.webhooks.size).toBe(0);
    await pg.db.update(schema.jobs).set({ stopRequestedAt: new Date() }).where(eq(schema.jobs.id, claimed.job));
    expect(await connectLinear(deps(), await saved(linear.apiKey, { organizationId: before }))).toMatchObject({ kind: "connected" });
  });

  test("a key Linear refuses fails the connection with the reason the page shows", async () => {
    expect(await connectLinear(deps(), await saved("lin_api_wrong"))).toMatchObject({ kind: "failed", detail: expect.stringContaining("Linear refused the API key") });
    expect(await sourceConfig(pg.db, "linear")).toMatchObject({ state: "failed", detail: expect.stringContaining("Linear refused the API key") });
    expect(linear.webhooks.size).toBe(0);
  });

  test("a refused webhook create fails the connection; the stored secret stays for the next run", async () => {
    const input = await saved(linear.apiKey);
    linear.scripted.set("WebhookCreate", [{ status: 200, body: { errors: [{ message: "url is not reachable", extensions: { code: "INVALID_INPUT" } }] } }]);
    expect(await connectLinear(deps(), input)).toMatchObject({ kind: "failed", detail: "Linear refused the setup: url is not reachable" });
    const secret = await storedSecret();
    expect(await connectLinear(deps(), input)).toMatchObject({ kind: "connected" });
    expect([...linear.webhooks.values()].map((h) => h.secret)).toEqual([secret!]);
  });

  test("an outage leaves the state as it is and throws, so Render retries the run", async () => {
    const input = await saved(linear.apiKey);
    const down = { status: 503, body: {} };
    linear.scripted.set("Viewer", [down, down, down]);
    await expect(connectLinear(deps(), input)).rejects.toBeInstanceOf(LinearError);
    expect(await sourceConfig(pg.db, "linear")).toMatchObject({ state: "connecting", detail: null });
    expect(await connectLinear(deps(), input)).toMatchObject({ kind: "connected" });
  });
});

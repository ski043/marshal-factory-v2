import { actorOf, RepoFullName } from "@factory/core";
import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { migrate } from "./migrate";
import { createDatabase, type Database } from "./pool";
import { sourceConnections } from "./schema";
import { sealingKeysFrom, unseal } from "./sealed";
import {
  ensureLinearWebhookSecret,
  linearWebhookSecret,
  patchSourceConnection,
  resealSourceConnections,
  saveSourceConnection,
  setSourceState,
  sourceConfig,
  sourceInbound,
  sourceOutbound,
  updateSourceConfig,
  workspaceOf,
} from "./source-connections";

const keys = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: "a".repeat(32) });
const OWNER = actorOf("owner1");
const repo = RepoFullName.parse("acme/web");
const slack = {
  config: { teamId: "T1", teamName: "Acme", botUserId: "B1", oauthClientId: "1.2", notify: { kind: "owner_dm" as const } },
  inbound: { signingSecret: "signing-secret", oauthClientSecret: "client-secret" },
  outbound: { botToken: "xoxb-bot-token" },
  state: "connected" as const,
};
const linear = {
  config: { organizationId: "org-1", organizationName: "Acme", urlKey: "acme", webhookId: null, webhookUrl: null, defaultRepo: null, oauthClientId: null },
  inbound: { webhookSecret: null, oauthClientSecret: null },
  outbound: { apiKey: "lin_api_key" },
  state: "connecting" as const,
};

describeDb("source connections on Postgres", () => {
  let database: TestDatabase;
  let pg: Database;

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 2);
  });
  beforeEach(async () => {
    await pg.db.delete(sourceConnections);
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  const sealed = async () => (await pg.db.select({ source: sourceConnections.source, inbound: sourceConnections.inbound, outbound: sourceConnections.outbound }).from(sourceConnections)).sort((a, b) => a.source.localeCompare(b.source));

  test("a saved connection reads back its config, inbound and outbound secrets, and stores no secret in the clear", async () => {
    await saveSourceConnection(pg.db, keys, "slack", slack, OWNER);
    expect(await sourceConfig(pg.db, "slack")).toMatchObject({ config: slack.config, state: "connected" });
    expect(await sourceInbound(pg.db, keys, "slack")).toEqual(slack.inbound);
    expect(await sourceOutbound(pg.db, keys, "slack")).toEqual(slack.outbound);
    expect(await sourceConfig(pg.db, "linear")).toBeNull();
    expect(await sourceInbound(pg.db, keys, "linear")).toBeNull();
    expect(await sourceOutbound(pg.db, keys, "linear")).toBeNull();
    const stored = JSON.stringify(await pg.db.select().from(sourceConnections));
    for (const secret of ["signing-secret", "client-secret", "xoxb-bot-token"]) expect(stored).not.toContain(secret);
  });

  test("a save replaces the source's row, and a config of the wrong shape is refused before anything is written", async () => {
    await saveSourceConnection(pg.db, keys, "slack", slack, OWNER);
    await saveSourceConnection(pg.db, keys, "slack", { ...slack, config: { ...slack.config, notify: { kind: "channel", id: "C1" } } }, OWNER);
    expect((await sourceConfig(pg.db, "slack"))?.config.notify).toEqual({ kind: "channel", id: "C1" });
    const wrong = { ...linear, config: { ...linear.config, defaultRepo: "not a repo" } } as unknown as typeof linear;
    await expect(saveSourceConnection(pg.db, keys, "linear", wrong, OWNER)).rejects.toThrow();
    expect(await sourceConfig(pg.db, "linear")).toBeNull();
  });

  test("each column is sealed under its own purpose and source, so no ciphertext opens as another", async () => {
    await saveSourceConnection(pg.db, keys, "slack", slack, OWNER);
    await saveSourceConnection(pg.db, keys, "linear", linear, OWNER);
    const rows = Object.fromEntries((await pg.db.select().from(sourceConnections)).map((r) => [r.source, r]));
    expect(JSON.parse(unseal(keys, "source_connections.slack.inbound", rows.slack!.inbound))).toEqual(slack.inbound);
    expect(() => unseal(keys, "source_connections.slack.outbound", rows.slack!.inbound)).toThrow();
    expect(() => unseal(keys, "source_connections.slack.inbound", rows.slack!.outbound)).toThrow();
    expect(() => unseal(keys, "source_connections.linear.outbound", rows.slack!.outbound)).toThrow();
    expect(JSON.parse(unseal(keys, "source_connections.linear.outbound", rows.linear!.outbound))).toEqual(linear.outbound);
  });

  test("reseal moves both columns of every connection to the current key, and the old key opens none afterwards", async () => {
    const old = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: "o".repeat(32) });
    await saveSourceConnection(pg.db, old, "slack", slack, OWNER);
    await saveSourceConnection(pg.db, old, "linear", linear, OWNER);
    const rotated = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: "n".repeat(32), FACTORY_ENCRYPTION_KEY_PREVIOUS: "o".repeat(32) });
    expect(await resealSourceConnections(pg.db, rotated)).toEqual({ slack: "resealed", linear: "resealed" });
    expect(await resealSourceConnections(pg.db, rotated)).toEqual({ slack: "current", linear: "current" });
    const fresh = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: "n".repeat(32) });
    expect(await sourceInbound(pg.db, fresh, "slack")).toEqual(slack.inbound);
    expect(await sourceOutbound(pg.db, fresh, "slack")).toEqual(slack.outbound);
    expect(await sourceOutbound(pg.db, fresh, "linear")).toEqual(linear.outbound);
    await expect(sourceInbound(pg.db, old, "linear")).rejects.toThrow();
  });

  test("inbound or outbound secrets of the wrong shape are refused before anything is written", async () => {
    const noSigningSecret = { ...slack, inbound: { oauthClientSecret: "client-secret" } } as unknown as typeof slack;
    const linearOutbound = { ...slack, outbound: { apiKey: "lin_api_key" } } as unknown as typeof slack;
    await expect(saveSourceConnection(pg.db, keys, "slack", noSigningSecret, OWNER)).rejects.toThrow();
    await expect(saveSourceConnection(pg.db, keys, "slack", linearOutbound, OWNER)).rejects.toThrow();
    expect(await sourceConfig(pg.db, "slack")).toBeNull();
  });

  test("an OAuth client is saved with both its id and its secret, or neither", async () => {
    const idOnly = { ...slack, inbound: { ...slack.inbound, oauthClientSecret: null } };
    const secretOnly = { ...slack, config: { ...slack.config, oauthClientId: null } };
    await expect(saveSourceConnection(pg.db, keys, "slack", idOnly, OWNER)).rejects.toThrow("both its id and its secret");
    await expect(saveSourceConnection(pg.db, keys, "slack", secretOnly, OWNER)).rejects.toThrow("both its id and its secret");
    expect(await sourceConfig(pg.db, "slack")).toBeNull();
    await saveSourceConnection(pg.db, keys, "linear", linear, OWNER);
    expect((await sourceConfig(pg.db, "linear"))?.config.oauthClientId).toBeNull();
  });

  test("the table refuses a source or state outside the known ones", async () => {
    const insert = (source: string, state: string) =>
      pg.db.execute(sql`insert into source_connections (source, config, inbound, outbound, state, updated_by) values (${source}, '{}', 'x', 'x', ${state}, 'owner1')`).then(
        () => "inserted",
        (error: Error) => String(error.cause ?? error),
      );
    expect(await insert("github", "connected")).toContain("source_connections_source");
    expect(await insert("slack", "paused")).toContain("source_connections_state");
  });

  test("setting the state records why and leaves config and secrets untouched, and the next save clears the reason", async () => {
    await saveSourceConnection(pg.db, keys, "slack", slack, OWNER);
    const before = await sealed();
    expect(await setSourceState(pg.db, "slack", "failed", "the bot token was revoked")).toBe(true);
    expect(await sourceConfig(pg.db, "slack")).toMatchObject({ config: slack.config, state: "failed", detail: "the bot token was revoked" });
    expect(await sealed()).toEqual(before);
    expect(await setSourceState(pg.db, "slack", "connected")).toBe(true);
    expect((await sourceConfig(pg.db, "slack"))?.detail).toBeNull();
    expect(await setSourceState(pg.db, "linear", "failed", "no row"), "no linear connection").toBe(false);
    await setSourceState(pg.db, "slack", "failed", "again");
    await saveSourceConnection(pg.db, keys, "slack", slack, OWNER);
    expect(await sourceConfig(pg.db, "slack")).toMatchObject({ state: "connected", detail: null });
  });

  test("a config update merges and validates the config, and never touches the secrets or the OAuth client id", async () => {
    await saveSourceConnection(pg.db, keys, "linear", linear, OWNER);
    const before = await sealed();
    expect(await updateSourceConfig(pg.db, "linear", { webhookId: "wh-1", defaultRepo: repo })).toEqual({ ...linear.config, webhookId: "wh-1", defaultRepo: repo });
    expect((await sourceConfig(pg.db, "linear"))?.config).toEqual({ ...linear.config, webhookId: "wh-1", defaultRepo: repo });
    expect(await sealed()).toEqual(before);

    await expect(updateSourceConfig(pg.db, "linear", { defaultRepo: "not a repo" } as never)).rejects.toThrow();
    await expect(updateSourceConfig(pg.db, "linear", { stray: true } as never), "the config is strict").rejects.toThrow();
    await updateSourceConfig(pg.db, "linear", { oauthClientId: "sneaked-in" } as never);
    expect((await sourceConfig(pg.db, "linear"))?.config).toEqual({ ...linear.config, webhookId: "wh-1", defaultRepo: repo });
    await expect(updateSourceConfig(pg.db, "slack", { teamName: "Acme" })).rejects.toThrow("no slack connection");
  });

  test("a patch changes state, detail and config but no secret and not the save time, and a superseded save's patch writes nothing", async () => {
    const { updatedAt } = await saveSourceConnection(pg.db, keys, "linear", linear, OWNER);
    const before = await sealed();
    expect(await patchSourceConnection(pg.db, "linear", updatedAt, { state: "connected", config: { webhookId: "wh-1" } })).toBe(true);
    expect(await sourceConfig(pg.db, "linear")).toMatchObject({ state: "connected", detail: null, updatedAt, config: { ...linear.config, webhookId: "wh-1" } });
    expect(await sealed()).toEqual(before);
    const newer = await saveSourceConnection(pg.db, keys, "linear", linear, OWNER);
    expect(await patchSourceConnection(pg.db, "linear", updatedAt, { state: "failed", detail: "late" }), "the older save's run is superseded").toBe(false);
    expect(await sourceConfig(pg.db, "linear")).toMatchObject({ state: "connecting", detail: null, updatedAt: newer.updatedAt });
    expect(await patchSourceConnection(pg.db, "linear", null, { state: "failed", detail: "auth" }), "an unguarded patch always applies").toBe(true);
    expect(await sourceConfig(pg.db, "linear")).toMatchObject({ state: "failed", detail: "auth" });
  });

  test("the webhook secret is generated once: a second run of the same save gets the stored one, and a superseded save gets none", async () => {
    const { updatedAt } = await saveSourceConnection(pg.db, keys, "linear", { ...linear, config: { ...linear.config, oauthClientId: "client-id" }, inbound: { webhookSecret: null, oauthClientSecret: "client" } }, OWNER);
    expect(await ensureLinearWebhookSecret(pg.db, keys, updatedAt, "first")).toBe("first");
    expect(await ensureLinearWebhookSecret(pg.db, keys, updatedAt, "second")).toBe("first");
    expect(await sourceInbound(pg.db, keys, "linear")).toEqual({ webhookSecret: "first", oauthClientSecret: "client" });
    expect(await linearWebhookSecret(pg.db, keys), "the narrow reader holds no OAuth secret").toEqual({ secret: "first", organizationId: "org-1" });
    await saveSourceConnection(pg.db, keys, "linear", linear, OWNER);
    expect(await ensureLinearWebhookSecret(pg.db, keys, updatedAt, "third")).toBeNull();
  });

  test("the workspace of a connection is the Linear organization or the Slack team", () => {
    expect(workspaceOf("linear", linear.config)).toBe("org-1");
    expect(workspaceOf("slack", slack.config)).toBe("T1");
  });

  test("a connection saved before its connect task ran has no workspace, until the task writes it", async () => {
    const pending = { ...linear, config: { ...linear.config, organizationId: null, organizationName: null, urlKey: null } };
    await saveSourceConnection(pg.db, keys, "linear", pending, OWNER);
    expect(workspaceOf("linear", (await sourceConfig(pg.db, "linear"))!.config)).toBeNull();
    const written = await updateSourceConfig(pg.db, "linear", { organizationId: "org-1", organizationName: "Acme", urlKey: "acme" });
    expect(workspaceOf("linear", written)).toBe("org-1");
    const slackPending = { ...slack, config: { ...slack.config, teamId: null, teamName: null, botUserId: null } };
    await saveSourceConnection(pg.db, keys, "slack", slackPending, OWNER);
    expect(workspaceOf("slack", (await sourceConfig(pg.db, "slack"))!.config)).toBeNull();
  });

  test("a state change and a config update each move updated_at forward", async () => {
    await saveSourceConnection(pg.db, keys, "slack", slack, OWNER);
    const at = async () => (await sourceConfig(pg.db, "slack"))!.updatedAt.getTime();
    const saved = await at();
    await Bun.sleep(5);
    await setSourceState(pg.db, "slack", "failed", "x");
    const failed = await at();
    expect(failed).toBeGreaterThan(saved);
    await Bun.sleep(5);
    await updateSourceConfig(pg.db, "slack", { teamName: "Renamed" });
    expect(await at()).toBeGreaterThan(failed);
  });
});

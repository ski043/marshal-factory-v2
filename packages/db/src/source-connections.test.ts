import { actorOf } from "@factory/core";
import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { migrate } from "./migrate";
import { createDatabase, type Database } from "./pool";
import { sourceConnections } from "./schema";
import { sealingKeysFrom, unseal } from "./sealed";
import { resealSourceConnections, saveSourceConnection, sourceConfig, sourceInbound, sourceOutbound } from "./source-connections";

const keys = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: "a".repeat(32) });
const OWNER = actorOf("owner1");
const slack = {
  config: { teamId: "T1", teamName: "Acme", botUserId: "B1", oauthClientId: "1.2", notify: { kind: "owner_dm" as const } },
  inbound: { signingSecret: "signing-secret", oauthClientSecret: "client-secret" },
  outbound: { botToken: "xoxb-bot-token" },
  state: "connected" as const,
};
const linear = {
  config: { organizationId: "org-1", organizationName: "Acme", urlKey: "acme", webhookId: null, defaultRepo: null, oauthClientId: null },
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
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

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
    await saveSourceConnection(pg.db, keys, "slack", { ...slack, config: { ...slack.config, notify: { kind: "channel", id: "C1" } } }, OWNER);
    expect((await sourceConfig(pg.db, "slack"))?.config.notify).toEqual({ kind: "channel", id: "C1" });
    const wrong = { ...linear, config: { ...linear.config, defaultRepo: "not a repo" } } as unknown as typeof linear;
    await expect(saveSourceConnection(pg.db, keys, "linear", wrong, OWNER)).rejects.toThrow();
    expect(await sourceConfig(pg.db, "linear")).toBeNull();
  });

  test("each column is sealed under its own purpose and source, so no ciphertext opens as another", async () => {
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
});

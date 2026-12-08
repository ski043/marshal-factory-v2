import { actorOf, ItemKey, JobId, SLACK_SYNC } from "@factory/core";
import { createDatabase, type Database, saveSourceConnection, schema, sealingKeysFrom, slackDeliveryHealth, sourceConfig, updateSourceConfig } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { describeDb, FakeSlack, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { connectSlack } from "./connect-slack";

const keys = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: "w".repeat(32) });

describeDb("connectSlack", () => {
  let database: TestDatabase;
  let pg: Database;
  const slack = new FakeSlack();

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 2);
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  const save = (botToken: string) =>
    saveSourceConnection(
      pg.db,
      keys,
      "slack",
      {
        config: { teamId: null, teamName: null, botUserId: null, oauthClientId: null, notify: { kind: "owner_dm" } },
        inbound: { signingSecret: slack.signingSecret, oauthClientSecret: null },
        outbound: { botToken },
        state: "connecting",
      },
      actorOf("owner1"),
    );
  const deps = () => ({ db: pg.db, keys, fetch: slack.fetch });

  test("stores the workspace and bot user the token belongs to, and connects; a retry converges", async () => {
    const { updatedAt } = await save(slack.botToken);
    const input = { savedAt: updatedAt.toISOString() };
    expect(await connectSlack(deps(), input)).toEqual({ kind: "connected", teamId: slack.team.id });
    expect(await connectSlack(deps(), input)).toEqual({ kind: "connected", teamId: slack.team.id });
    expect(await sourceConfig(pg.db, "slack")).toMatchObject({
      state: "connected",
      config: { teamId: slack.team.id, teamName: slack.team.name, botUserId: slack.botUserId, oauthClientId: null, notify: { kind: "owner_dm" } },
    });
  });

  test("notifications start from the first connect, which a reconnect keeps; a reconnect retries stuck messages", async () => {
    const { updatedAt } = await save(slack.botToken);
    const first = new Date("2026-12-08T10:00:00Z");
    await connectSlack({ ...deps(), clock: () => first }, { savedAt: updatedAt.toISOString() });
    expect((await sourceConfig(pg.db, "slack"))?.config.notifyFrom).toBe(first.toISOString());
    const now = new Date();
    await pg.db.insert(schema.slackMessages).values({
      id: "stuck",
      itemKey: ItemKey.parse("question:dashboard:a#1:q"),
      job: JobId.parse("dashboard:a"),
      kind: "question",
      channel: "D1",
      state: "open",
      ts: "1.1",
      fingerprint: "f",
      firstClaimedAt: now,
      claimedAt: now,
      claimedBy: "run",
      failures: SLACK_SYNC.maxFailures,
      lastError: "Slack chat.update failed: fatal_error",
      updatedAt: now,
    });
    expect((await slackDeliveryHealth(pg.db)).stuck).toBe(1);
    await connectSlack({ ...deps(), clock: () => new Date("2026-12-09T10:00:00Z") }, { savedAt: updatedAt.toISOString() });
    expect((await sourceConfig(pg.db, "slack"))?.config.notifyFrom).toBe(first.toISOString());
    expect(await slackDeliveryHealth(pg.db)).toEqual({ stuck: 0, lastError: null });
    await pg.db.delete(schema.slackMessages);
  });

  test("a token Slack refuses fails the connection with a reason the owner can act on", async () => {
    const { updatedAt } = await save("xoxb-not-the-right-token");
    expect(await connectSlack(deps(), { savedAt: updatedAt.toISOString() })).toEqual({ kind: "failed", reason: expect.stringContaining("refused the bot token") });
    expect((await sourceConfig(pg.db, "slack"))?.state).toBe("failed");
  });

  test("a run for an older save, or a retry after the owner changed the destination, checks the token saved now", async () => {
    const { updatedAt: older } = await save("xoxb-not-the-right-token");
    await save(slack.botToken);
    await updateSourceConfig(pg.db, "slack", { notify: { kind: "channel", id: "C0FACTORY" } });
    expect(await connectSlack(deps(), { savedAt: older.toISOString() })).toEqual({ kind: "connected", teamId: slack.team.id });
    expect(await sourceConfig(pg.db, "slack")).toMatchObject({ state: "connected", config: { notify: { kind: "channel", id: "C0FACTORY" } } });
  });

  test("a token replaced while Slack was being asked is left for the run of the new save", async () => {
    await save(slack.botToken);
    const replacing = { ...deps(), fetch: async (url: URL, init: RequestInit) => {
      await save("xoxb-the-newer-token-000");
      return slack.fetch(url, init);
    } };
    expect(await connectSlack(replacing, { savedAt: new Date().toISOString() })).toEqual({ kind: "superseded" });
    expect((await sourceConfig(pg.db, "slack"))?.state).toBe("connecting");
  });
});

import { actorOf } from "@factory/core";
import { createDatabase, type Database, saveSourceConnection, sealingKeysFrom, sourceConfig } from "@factory/db";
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
        config: { teamId: null, teamName: "", botUserId: null, oauthClientId: "1.2", notify: { kind: "owner_dm" } },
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
      config: { teamId: slack.team.id, teamName: slack.team.name, botUserId: slack.botUserId, oauthClientId: "1.2", notify: { kind: "owner_dm" } },
    });
  });

  test("a token Slack refuses fails the connection with a reason the owner can act on", async () => {
    const { updatedAt } = await save("xoxb-not-the-right-token");
    expect(await connectSlack(deps(), { savedAt: updatedAt.toISOString() })).toEqual({ kind: "failed", reason: expect.stringContaining("refused the bot token") });
    expect((await sourceConfig(pg.db, "slack"))?.state).toBe("failed");
  });

  test("a check started for an older save leaves the newer one alone", async () => {
    const { updatedAt: older } = await save("xoxb-not-the-right-token");
    await Bun.sleep(2);
    await save(slack.botToken);
    expect(await connectSlack(deps(), { savedAt: older.toISOString() })).toEqual({ kind: "superseded" });
    expect((await sourceConfig(pg.db, "slack"))?.state).toBe("connecting");
  });
});

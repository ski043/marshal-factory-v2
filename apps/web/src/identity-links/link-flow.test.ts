import { actorOf, type ConnectedSource } from "@factory/core";
import { createDatabase, type Database, identitiesOf, principalOfExternal, saveSourceConnection, schema, sealingKeysFrom } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { describeDb, FakeIdentityProvider, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { finishLink, type LinkDeps, linkClient, startLink } from "./link-flow";
import { linkProviders } from "./providers";

const secret = "better-auth-secret-for-tests-0123456789";
const keys = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: "k".repeat(32) });
const OWNER = { userId: "owner1", sessionId: "session-owner" };
const MONA = { userId: "mona1", sessionId: "session-mona" };
const redirectUri = (provider: ConnectedSource) => `http://factory.test/account/link/${provider}/callback`;

const slackConnection = (oauthClientId: string | null) => ({
  config: { teamId: "T1", teamName: "Acme", botUserId: "B1", oauthClientId, notify: { kind: "owner_dm" as const } },
  inbound: { signingSecret: "signing", oauthClientSecret: oauthClientId ? "slack-client-secret" : null },
  outbound: { botToken: "xoxb-1" },
  state: "connected" as const,
});
const linearConnection = {
  config: { organizationId: "org-1", organizationName: "Acme", urlKey: "acme", webhookId: null, defaultRepo: null, oauthClientId: "linear-client" },
  inbound: { webhookSecret: null, oauthClientSecret: "linear-client-secret" },
  outbound: { apiKey: "lin_api" },
  state: "connected" as const,
};

describeDb("linking a Slack or Linear account", () => {
  let database: TestDatabase;
  let pg: Database;
  let fake: FakeIdentityProvider;

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 4);
    await pg.db.insert(schema.users).values([
      { id: "owner1", name: "Octo Cat", email: "octocat@example.test", githubLogin: "octocat" },
      { id: "mona1", name: "Mona", email: "mona@example.test", githubLogin: "monalisa" },
    ]);
    await pg.db.insert(schema.accounts).values({ id: "acc-owner", userId: "owner1", providerId: "github", accountId: "583231" });
    await pg.db.insert(schema.ownerBinding).values({ githubId: "583231", githubLogin: "octocat" });
    await saveSourceConnection(pg.db, keys, "slack", slackConnection("slack-client"), actorOf("owner1"));
    await saveSourceConnection(pg.db, keys, "linear", linearConnection, actorOf("owner1"));
  });
  beforeEach(async () => {
    await pg.db.delete(schema.identityLinks);
    fake = new FakeIdentityProvider().addClient("slack-client", "slack-client-secret").addClient("linear-client", "linear-client-secret");
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  async function deps(provider: ConnectedSource, now = Date.now()): Promise<LinkDeps> {
    return { db: pg.db, secret, provider: linkProviders({ fetch: fake.fetch, at: (url) => new URL(url) })[provider], client: await linkClient(pg.db, keys, provider), redirectUri: redirectUri(provider), now };
  }

  async function roundTrip(provider: ConnectedSource, starter: typeof OWNER, finisher = starter) {
    const authorize = await startLink(await deps(provider), provider, starter);
    if (!authorize) throw new Error("the start route refused");
    const back = fake.authorize(authorize);
    const query = { state: back.searchParams.get("state"), code: back.searchParams.get("code") };
    return { authorize, query, outcome: await finishLink(await deps(provider), provider, finisher, query) };
  }

  test("a Slack round trip binds the account the provider proved, in the connected team, and acts as the owner", async () => {
    fake.signInAs("slack", { userId: "U-OCTO", workspaceId: "T1", name: "Octo Cat" });
    const { authorize, outcome } = await roundTrip("slack", OWNER);
    expect([authorize.origin + authorize.pathname, [...authorize.searchParams.keys()].sort()]).toEqual([
      "https://slack.com/openid/connect/authorize",
      ["client_id", "redirect_uri", "response_type", "scope", "state", "team"],
    ]);
    expect(Object.fromEntries(authorize.searchParams)).toMatchObject({ client_id: "slack-client", team: "T1", scope: "openid profile", redirect_uri: redirectUri("slack") });
    expect(outcome).toBe("linked");
    expect(await identitiesOf(pg.db, "owner1")).toMatchObject([{ provider: "slack", externalId: "U-OCTO", workspaceId: "T1", displayName: "Octo Cat" }]);
    expect(await principalOfExternal(pg.db, "slack", "U-OCTO")).toMatchObject({ id: "owner1", role: "owner" });
  });

  test("a Linear round trip reads the viewer, binds it, and revokes the token so the factory holds nothing that acts as the person", async () => {
    fake.signInAs("linear", { userId: "lin-user-1", workspaceId: "org-1", name: "Octo Cat" });
    const { authorize, outcome } = await roundTrip("linear", OWNER);
    expect(authorize.searchParams.get("scope")).toBe("read");
    expect(outcome).toBe("linked");
    expect(await identitiesOf(pg.db, "owner1")).toMatchObject([{ provider: "linear", externalId: "lin-user-1", workspaceId: "org-1" }]);
    expect(fake.revoked).toHaveLength(1);
    expect(fake.live.size).toBe(0);
  });

  test("a tampered, replayed or another session's state is refused before any code is exchanged", async () => {
    fake.signInAs("slack", { userId: "U-OCTO", workspaceId: "T1", name: "Octo Cat" });
    const authorize = await startLink(await deps("slack"), "slack", OWNER);
    const back = fake.authorize(authorize!);
    const state = back.searchParams.get("state")!;
    const code = back.searchParams.get("code");
    expect(await finishLink(await deps("slack"), "slack", OWNER, { state: `${state}x`, code })).toBe("bad_state");
    expect(await finishLink(await deps("slack"), "slack", MONA, { state, code }), "another session").toBe("bad_state");
    expect(await finishLink(await deps("linear"), "linear", OWNER, { state, code }), "another provider's flow").toBe("bad_state");
    expect(await finishLink(await deps("slack"), "slack", OWNER, { state: null, code })).toBe("bad_state");
    expect(fake.live.size, "no code was exchanged").toBe(0);
    expect(await finishLink(await deps("slack"), "slack", OWNER, { state, code })).toBe("linked");
    expect(await finishLink(await deps("slack"), "slack", OWNER, { state, code }), "a replay").toBe("bad_state");
    const late = fake.authorize((await startLink(await deps("slack"), "slack", OWNER))!);
    const lateQuery = { state: late.searchParams.get("state"), code: late.searchParams.get("code") };
    expect(await finishLink(await deps("slack", Date.now() + 61 * 60_000), "slack", OWNER, lateQuery), "an hour later").toBe("bad_state");
  });

  test("an account in another workspace than the connected one is refused and links nothing", async () => {
    fake.signInAs("slack", { userId: "U-ELSEWHERE", workspaceId: "T2", name: "Octo Cat" });
    expect((await roundTrip("slack", OWNER)).outcome).toBe("wrong_workspace");
    fake.signInAs("linear", { userId: "lin-elsewhere", workspaceId: "org-2", name: "Octo Cat" });
    expect((await roundTrip("linear", OWNER)).outcome).toBe("wrong_workspace");
    expect(await identitiesOf(pg.db, "owner1")).toEqual([]);
  });

  test("linking the same account again is a relink, and an account another user linked moves to whoever proves it", async () => {
    fake.signInAs("slack", { userId: "U-SHARED", workspaceId: "T1", name: "Shared" });
    expect((await roundTrip("slack", MONA)).outcome).toBe("linked");
    expect((await roundTrip("slack", MONA)).outcome).toBe("relinked");
    expect((await roundTrip("slack", OWNER)).outcome).toBe("moved");
    expect(await identitiesOf(pg.db, "mona1")).toEqual([]);
    expect(await identitiesOf(pg.db, "owner1")).toMatchObject([{ externalId: "U-SHARED" }]);
  });

  test("a denied approval or a code the provider refuses is an exchange failure", async () => {
    expect((await roundTrip("slack", OWNER)).outcome, "no one signed in, so the provider sends access_denied").toBe("exchange_failed");
    fake.signInAs("slack", { userId: "U-OCTO", workspaceId: "T1", name: "Octo Cat" });
    fake.clients.set("slack-client", "rotated-at-slack");
    expect((await roundTrip("slack", OWNER)).outcome, "the stored client secret is stale").toBe("exchange_failed");
    expect(await identitiesOf(pg.db, "owner1")).toEqual([]);
  });

  test("a source with no OAuth client offers no link, and a callback for it says it is not connected", async () => {
    await saveSourceConnection(pg.db, keys, "slack", slackConnection(null), actorOf("owner1"));
    try {
      expect(await linkClient(pg.db, keys, "slack")).toBeNull();
      expect(await startLink(await deps("slack"), "slack", OWNER)).toBeNull();
      const linking = await deps("linear");
      const state = new URL((await startLink(linking, "linear", OWNER))!).searchParams.get("state");
      expect(await finishLink({ ...linking, client: null }, "linear", OWNER, { state, code: "any" })).toBe("not_connected");
    } finally {
      await saveSourceConnection(pg.db, keys, "slack", slackConnection("slack-client"), actorOf("owner1"));
    }
  });
});

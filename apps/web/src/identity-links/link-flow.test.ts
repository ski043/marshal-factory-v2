import { actorOf, type ConnectedSource } from "@factory/core";
import { createDatabase, type Database, identitiesOf, linkIdentity, principalOfExternal, saveSourceConnection, schema, sealingKeysFrom } from "@factory/db";
import { eq, sql } from "drizzle-orm";
import { migrate } from "@factory/db/migrate";
import { describeDb, FakeIdentityProvider, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { finishLink, type LinkDeps, linkClient, startLink } from "./link-flow";
import { linkRows } from "./link-rows";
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
    const authorize = await startLink(await deps(provider), starter);
    if (!authorize) throw new Error("the start route refused");
    const back = fake.authorize(authorize);
    const query = { state: back.searchParams.get("state"), code: back.searchParams.get("code") };
    return { authorize, query, outcome: await finishLink(await deps(provider), finisher, query) };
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
    expect(await principalOfExternal(pg.db, "slack", "U-OCTO", "T1")).toMatchObject({ id: "owner1", role: "owner" });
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
    const authorize = await startLink(await deps("slack"), OWNER);
    const back = fake.authorize(authorize!);
    const state = back.searchParams.get("state")!;
    const code = back.searchParams.get("code");
    expect(await finishLink(await deps("slack"), OWNER, { state: `${state}x`, code })).toBe("bad_state");
    expect(await finishLink(await deps("slack"), MONA, { state, code }), "another session").toBe("bad_state");
    expect(await finishLink(await deps("linear"), OWNER, { state, code }), "another provider's flow").toBe("bad_state");
    expect(await finishLink(await deps("slack"), OWNER, { state: null, code })).toBe("bad_state");
    expect(fake.live.size, "no code was exchanged").toBe(0);
    expect(await finishLink(await deps("slack"), OWNER, { state, code })).toBe("linked");
    expect(await finishLink(await deps("slack"), OWNER, { state, code }), "a replay").toBe("bad_state");
    const late = fake.authorize((await startLink(await deps("slack"), OWNER))!);
    const lateQuery = { state: late.searchParams.get("state"), code: late.searchParams.get("code") };
    expect(await finishLink(await deps("slack", Date.now() + 11 * 60_000), OWNER, lateQuery), "eleven minutes later").toBe("bad_state");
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
      expect(await startLink(await deps("slack"), OWNER)).toBeNull();
      const linking = await deps("linear");
      const state = new URL((await startLink(linking, OWNER))!).searchParams.get("state");
      expect(await finishLink({ ...linking, client: null }, OWNER, { state, code: "any" })).toBe("not_connected");
    } finally {
      await saveSourceConnection(pg.db, keys, "slack", slackConnection("slack-client"), actorOf("owner1"));
    }
  });

  test("the /account rows come from config alone, so a sealed column the page cannot open still offers the link", async () => {
    await pg.db.update(schema.sourceConnections).set({ inbound: "not-a-sealed-value" }).where(eq(schema.sourceConnections.source, "slack"));
    try {
      expect(await linkRows(pg.db, "owner1")).toEqual([
        { provider: "linear", connection: "linkable", link: null },
        { provider: "slack", connection: "linkable", link: null },
      ]);
      await expect(linkClient(pg.db, keys, "slack"), "starting the link does unseal").rejects.toThrow();
    } finally {
      await saveSourceConnection(pg.db, keys, "slack", slackConnection("slack-client"), actorOf("owner1"));
    }
  });

  test("a connection that cannot be read makes only its own row unavailable", async () => {
    await linkIdentity(pg.db, "owner1", { provider: "slack", externalId: "U-OCTO", workspaceId: "T1", displayName: "Octo Cat" });
    await pg.db.update(schema.sourceConnections).set({ config: sql`'{"teamId": 5}'::jsonb` }).where(eq(schema.sourceConnections.source, "slack"));
    try {
      expect(await linkRows(pg.db, "owner1")).toEqual([
        { provider: "linear", connection: "linkable", link: null },
        { provider: "slack", connection: "unavailable", link: { displayName: "Octo Cat", inConnectedWorkspace: false } },
      ]);
    } finally {
      await saveSourceConnection(pg.db, keys, "slack", slackConnection("slack-client"), actorOf("owner1"));
    }
  });

  test("a link proved in another workspace than the connected one shows as such and acts as no one", async () => {
    await linkIdentity(pg.db, "owner1", { provider: "slack", externalId: "U-OCTO", workspaceId: "T-BEFORE", displayName: "Octo Cat" });
    expect((await linkRows(pg.db, "owner1")).find((row) => row.provider === "slack")).toEqual({ provider: "slack", connection: "linkable", link: { displayName: "Octo Cat", inConnectedWorkspace: false } });
    expect(await principalOfExternal(pg.db, "slack", "U-OCTO", "T1")).toBeNull();
    fake.signInAs("slack", { userId: "U-OCTO", workspaceId: "T1", name: "Octo Cat" });
    expect((await roundTrip("slack", OWNER)).outcome, "reconnecting in the connected team").toBe("relinked");
    expect((await linkRows(pg.db, "owner1")).find((row) => row.provider === "slack")?.link).toEqual({ displayName: "Octo Cat", inConnectedWorkspace: true });
    expect(await principalOfExternal(pg.db, "slack", "U-OCTO", "T1")).toMatchObject({ id: "owner1" });
  });

  test("a connection whose workspace the connect task has not read yet offers no link", async () => {
    const pending = slackConnection("slack-client");
    await saveSourceConnection(pg.db, keys, "slack", { ...pending, config: { ...pending.config, teamId: null } }, actorOf("owner1"));
    try {
      expect((await linkRows(pg.db, "owner1")).find((row) => row.provider === "slack")?.connection).toBe("ask_owner");
      expect(await linkClient(pg.db, keys, "slack")).toBeNull();
    } finally {
      await saveSourceConnection(pg.db, keys, "slack", slackConnection("slack-client"), actorOf("owner1"));
    }
  });

  test("a user with no link sees no row for a source nobody connected", async () => {
    await pg.db.delete(schema.sourceConnections).where(eq(schema.sourceConnections.source, "linear"));
    try {
      expect((await linkRows(pg.db, "mona1")).map((row) => row.provider)).toEqual(["slack"]);
    } finally {
      await saveSourceConnection(pg.db, keys, "linear", linearConnection, actorOf("owner1"));
    }
  });
});

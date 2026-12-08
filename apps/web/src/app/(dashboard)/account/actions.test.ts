import { createDatabase, type Database, identitiesOf, linkIdentity, schema } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { redirect } from "next/navigation";
import type { LinkClient } from "../../../identity-links/link-flow";
import { linkProviders } from "../../../identity-links/providers";
import * as services from "../../../services";

let signedIn = false;
const deleted: { id: string }[] = [];
let database: Database | undefined;
let client: LinkClient | null = null;

mock.module("../../../principal", () => ({
  requirePrincipal: async () => (signedIn ? { id: "user-1", sessionId: "session-1" } : redirect("/sign-in")),
}));
mock.module("../../../auth", () => ({
  auth: () => ({ api: { deletePasskey: async ({ body }: { body: { id: string } }) => void deleted.push(body) } }),
}));
mock.module("../../../services", () => ({
  ...services,
  db: () => {
    if (!database) throw new Error("the action reached the database");
    return database;
  },
}));
mock.module("../../../identity-links/deps", () => ({
  linkDeps: async (provider: "slack" | "linear") => ({
    db: database!.db,
    secret: "better-auth-secret-for-tests-0123456789",
    provider: linkProviders({ fetch, at: (url) => new URL(url) })[provider],
    client,
    redirectUri: `http://factory.test/account/link/${provider}/callback`,
    now: Date.now(),
  }),
}));
mock.module("next/headers", () => ({ headers: async () => new Headers() }));
mock.module("next/cache", () => ({ revalidatePath: () => {} }));

const { disconnectIdentity, removePasskey, startLinking } = await import("./actions");

const formOf = (fields: Record<string, string>) => {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) form.set(name, value);
  return form;
};

const thrownBy = (run: Promise<unknown>) =>
  run.then(
    () => null,
    (thrown: unknown) => thrown,
  ) as Promise<{ digest?: string } | null>;

beforeEach(() => {
  signedIn = false;
  deleted.length = 0;
  client = null;
});

test("a signed-out request is sent to sign-in and removes nothing", async () => {
  expect((await thrownBy(removePasskey(formOf({ id: "pk-1" }))))?.digest).toStartWith("NEXT_REDIRECT;replace;/sign-in;");
  expect(deleted).toEqual([]);
});

test("a signed-in person removes the passkey they name", async () => {
  signedIn = true;
  await removePasskey(formOf({ id: "pk-1" }));
  expect(deleted).toEqual([{ id: "pk-1" }]);
});

describeDb("disconnecting a linked account", () => {
  let fresh: TestDatabase;

  beforeAll(async () => {
    fresh = await freshDatabase({ setup: migrate });
    database = createDatabase(fresh.url, 2);
    await database.db.insert(schema.users).values([
      { id: "user-1", name: "Octo", email: "octo@example.test", githubLogin: "octocat" },
      { id: "user-2", name: "Mona", email: "mona@example.test", githubLogin: "monalisa" },
    ]);
    await linkIdentity(database.db, "user-1", { provider: "slack", externalId: "U1", workspaceId: "T1", displayName: "Octo" });
    await linkIdentity(database.db, "user-1", { provider: "linear", externalId: "lin-1", workspaceId: "org-1", displayName: "Octo" });
    await linkIdentity(database.db, "user-2", { provider: "slack", externalId: "U2", workspaceId: "T1", displayName: "Mona" });
  });
  afterAll(async () => {
    await database?.end();
    database = undefined;
    await fresh?.drop();
  });

  test("unlinks only the signed-in person's own account for that provider, and a signed-out request unlinks nothing", async () => {
    const providers = async (userId: string) => (await identitiesOf(database!.db, userId)).map((l) => l.provider);
    expect((await thrownBy(disconnectIdentity(formOf({ provider: "slack" }))))?.digest).toStartWith("NEXT_REDIRECT;replace;/sign-in;");
    expect(await providers("user-1")).toEqual(["linear", "slack"]);

    signedIn = true;
    await disconnectIdentity(formOf({ provider: "slack", userId: "user-2" }));
    expect(await providers("user-1")).toEqual(["linear"]);
    expect(await providers("user-2")).toEqual(["slack"]);
    expect(await thrownBy(disconnectIdentity(formOf({ provider: "github" }))), "only Slack and Linear links exist").not.toBeNull();
    expect(await providers("user-1")).toEqual(["linear"]);
  });
});

describeDb("starting a link", () => {
  let fresh: TestDatabase;
  const states = async () => (await database!.db.select({ identifier: schema.verifications.identifier }).from(schema.verifications)).map((v) => v.identifier);

  beforeAll(async () => {
    fresh = await freshDatabase({ setup: migrate });
    database = createDatabase(fresh.url, 2);
  });
  afterAll(async () => {
    await database?.end();
    database = undefined;
    await fresh?.drop();
  });

  test("sends a signed-in person to the provider with a fresh state, and issues nothing for a signed-out one or an unconnected source", async () => {
    expect((await thrownBy(startLinking(formOf({ provider: "slack" }))))?.digest).toStartWith("NEXT_REDIRECT;replace;/sign-in;");
    signedIn = true;
    expect((await thrownBy(startLinking(formOf({ provider: "slack" }))))?.digest).toStartWith("NEXT_REDIRECT;replace;/account?link=not_connected&provider=slack;");
    expect(await states()).toEqual([]);

    client = { clientId: "slack-client", clientSecret: "slack-secret", workspaceId: "T1" };
    const digest = (await thrownBy(startLinking(formOf({ provider: "slack" }))))?.digest ?? "";
    const authorize = new URL(digest.split(";")[2]!);
    expect(authorize.origin + authorize.pathname).toBe("https://slack.com/openid/connect/authorize");
    expect(authorize.searchParams.get("team")).toBe("T1");
    expect(await states()).toHaveLength(1);
    expect((await states())[0]).toStartWith("link:slack:");
    expect(await thrownBy(startLinking(formOf({ provider: "github" }))), "only Slack and Linear links exist").not.toHaveProperty("digest");
  });
});

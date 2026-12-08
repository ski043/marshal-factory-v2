import { createDatabase, type Database, identitiesOf, linkIdentity, schema } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { redirect } from "next/navigation";
import * as services from "../../../services";

let signedIn = false;
const deleted: { id: string }[] = [];
let database: Database | undefined;

mock.module("../../../principal", () => ({
  requirePrincipal: async () => (signedIn ? { id: "user-1" } : redirect("/sign-in")),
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
mock.module("next/headers", () => ({ headers: async () => new Headers() }));
mock.module("next/cache", () => ({ revalidatePath: () => {} }));

const { disconnectIdentity, removePasskey } = await import("./actions");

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

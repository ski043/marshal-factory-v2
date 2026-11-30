import { createDatabase, type Database, listConnections, schema, sealingKeysFrom } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { redirect } from "next/navigation";
import * as services from "../../../services";

const keys = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: randomBytes(32).toString("base64") });
let signedIn: { id: string } | null = null;
let database: Database | undefined;

mock.module("../../../owner", () => ({
  requireOwner: async () => signedIn ?? redirect("/sign-in"),
}));
mock.module("../../../services", () => ({
  ...services,
  db: () => {
    if (!database) throw new Error("the action reached the database");
    return database;
  },
  sealingKey: () => keys,
}));

const { saveApiKey } = await import("./actions");

const keyForm = (apiKey: string, provider = "codex") => {
  const form = new FormData();
  form.set("provider", provider);
  form.set("apiKey", apiKey);
  return form;
};

const redirectOf = async (pending: Promise<unknown>): Promise<string> => {
  const error = (await pending.then(
    () => null,
    (thrown: unknown) => thrown,
  )) as { digest?: string } | null;
  expect(error?.digest).toStartWith("NEXT_REDIRECT");
  return error!.digest!.split(";")[2]!;
};

describeDb("the Connect screen's saveApiKey action", () => {
  let pg: TestDatabase;

  beforeAll(async () => {
    pg = await freshDatabase({ setup: migrate });
    database = createDatabase(pg.url, 1);
  });
  beforeEach(async () => {
    await database!.db.delete(schema.connections);
  });
  afterAll(async () => {
    await database?.end();
    await pg?.drop();
  });

  test("saveApiKey refuses a non-owner, an empty key and a 4 KB key", async () => {
    signedIn = null;
    expect(await redirectOf(saveApiKey({ error: null }, keyForm("sk-test-p4-nonowner00000")))).toBe("/sign-in");
    expect(await redirectOf(saveApiKey({ error: null }, keyForm(""))), "the owner check comes before the key is read").toBe("/sign-in");

    signedIn = { id: "owner-1" };
    expect(await saveApiKey({ error: null }, keyForm("   "))).toEqual({ error: "Paste a key first." });
    expect(await saveApiKey({ error: null }, keyForm("k".repeat(4096)))).toEqual({ error: "A key is at most 512 characters." });
    expect(await saveApiKey({ error: null }, keyForm("sk-test-p4-claude000000", "claude"))).toEqual({ error: "Unknown provider." });

    expect(await listConnections(database!.db)).toEqual([]);
  });

  test("an owner's key is saved under its hint and only the hint comes back", async () => {
    signedIn = { id: "owner-1" };
    const location = await redirectOf(saveApiKey({ error: null }, keyForm("  sk-test-p4-savedkey00004f2a\n")));

    expect(location).toBe("/connect?result=saved&provider=codex");
    expect(await listConnections(database!.db)).toEqual([{ provider: "codex", method: "api_key", hint: "key ending 4f2a", updatedAt: expect.any(Date) }]);
    const [row] = await database!.db.select().from(schema.connections);
    expect<string | undefined>(row?.updatedBy).toBe("user:owner-1");
  });
});

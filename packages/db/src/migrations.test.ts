import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import journal from "../drizzle/meta/_journal.json";
import { migrate } from "./migrate";
import { migrationCount } from "./migrations";
import { createDatabase, type Database } from "./pool";
import { ownerBinding } from "./schema";

describeDb("migrations", () => {
  let database: TestDatabase;
  let pg: Database;

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 1);
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  test("counts every journal entry once, even after a second migrate", async () => {
    expect(await migrationCount(pg.db)).toBe(journal.entries.length);
    await migrate(database.url);
    expect(await migrationCount(pg.db)).toBe(journal.entries.length);
  });

  test("owner_binding holds at most one row", async () => {
    await pg.db.insert(ownerBinding).values({ githubId: "1", githubLogin: "octocat" });
    await expect(pg.db.insert(ownerBinding).values({ githubId: "2", githubLogin: "hubot" }).execute()).rejects.toMatchObject({ cause: { constraint: "owner_binding_pkey" } });
    await expect(pg.db.insert(ownerBinding).values({ singleton: false, githubId: "2", githubLogin: "hubot" }).execute()).rejects.toMatchObject({ cause: { constraint: "owner_binding_one_row" } });
    expect(await pg.db.select().from(ownerBinding)).toMatchObject([{ githubId: "1", githubLogin: "octocat" }]);
  });
});

import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import journal from "../drizzle/meta/_journal.json";
import { migrate } from "./migrate";
import { migrationCount } from "./migrations";
import { createDatabase, type Database } from "./pool";

describeDb("migrationCount", () => {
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
});

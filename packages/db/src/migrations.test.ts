import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate as applyMigrations } from "drizzle-orm/node-postgres/migrator";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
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

describeDb("migrations one deploy at a time", () => {
  test("each migration applies on a database already at the one before it", async () => {
    const database = await freshDatabase({});
    const source = fileURLToPath(new URL("../drizzle", import.meta.url));
    const staged = mkdtempSync(join(tmpdir(), "factory-migrations-"));
    mkdirSync(join(staged, "meta"));
    const client = new pg.Client({ connectionString: database.url });
    await client.connect();
    try {
      for (const [index, entry] of journal.entries.entries()) {
        copyFileSync(join(source, `${entry.tag}.sql`), join(staged, `${entry.tag}.sql`));
        writeFileSync(join(staged, "meta", "_journal.json"), JSON.stringify({ ...journal, entries: journal.entries.slice(0, index + 1) }));
        await applyMigrations(drizzle({ client }), { migrationsFolder: staged }).catch((error: unknown) => {
          throw new Error(`${entry.tag} fails on a database at the migration before it`, { cause: error });
        });
      }
    } finally {
      await client.end();
      rmSync(staged, { recursive: true, force: true });
      await database.drop();
    }
  });
});

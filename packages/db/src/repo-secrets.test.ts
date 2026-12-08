import { actorOf, RepoFullName } from "@factory/core";
import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { migrate } from "./migrate";
import { createDatabase, type Database } from "./pool";
import { deleteRepoSecret, listRepoSecrets, resealRepoSecrets, saveRepoSecret, unsealRepoSecrets } from "./repo-secrets";
import { addRepo } from "./repos";
import { repoSecrets, repos } from "./schema";
import { sealingKeysFrom } from "./sealed";

const repo = RepoFullName.parse("acme/app");
const other = RepoFullName.parse("acme/other");
const keys = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: "a".repeat(32) });
const VALUE = "tok-3f9a1c77e2b04d5e";
const owner = actorOf("owner1");

describeDb("repo secrets on Postgres", () => {
  let database: TestDatabase;
  let pg: Database;
  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 2);
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });
  beforeEach(async () => {
    await pg.db.delete(repoSecrets);
    await pg.db.delete(repos);
    await addRepo(pg.db, repo);
    await addRepo(pg.db, other);
  });

  test("a saved value is stored sealed, listed by name and time only, and opens only on the Workflow side", async () => {
    await saveRepoSecret(pg.db, keys, { repo, name: "API_TOKEN", value: VALUE }, owner);
    const listed = await listRepoSecrets(pg.db);
    expect(listed).toEqual([{ repo, name: "API_TOKEN", updatedAt: expect.any(Date) }]);
    expect(JSON.stringify(listed)).not.toContain(VALUE);
    const dump = await pg.db.execute(sql`select row_to_json(s)::text as row from repo_secrets s`);
    expect(JSON.stringify(dump.rows)).not.toContain(VALUE);
    expect(await unsealRepoSecrets(pg.db, keys, repo)).toEqual([{ name: "API_TOKEN", value: VALUE }]);
    expect(await unsealRepoSecrets(pg.db, keys, other)).toEqual([]);
  });

  test("saving a name again replaces its value and records who saved it", async () => {
    await saveRepoSecret(pg.db, keys, { repo, name: "API_TOKEN", value: VALUE }, owner);
    await saveRepoSecret(pg.db, keys, { repo, name: "API_TOKEN", value: `${VALUE}-2` }, actorOf("owner2"));
    expect(await unsealRepoSecrets(pg.db, keys, repo)).toEqual([{ name: "API_TOKEN", value: `${VALUE}-2` }]);
    expect((await pg.db.select({ by: repoSecrets.updatedBy }).from(repoSecrets))[0]?.by).toBe(actorOf("owner2"));
  });

  test("a sealed value copied to another name or repo does not open", async () => {
    await saveRepoSecret(pg.db, keys, { repo, name: "API_TOKEN", value: VALUE }, owner);
    const [row] = await pg.db.select({ sealed: repoSecrets.sealed }).from(repoSecrets);
    await pg.db.insert(repoSecrets).values([
      { repo, name: "COPIED", sealed: row!.sealed, updatedBy: owner },
      { repo: other, name: "API_TOKEN", sealed: row!.sealed, updatedBy: owner },
    ]);
    await expect(unsealRepoSecrets(pg.db, keys, repo)).rejects.toThrow();
    await expect(unsealRepoSecrets(pg.db, keys, other)).rejects.toThrow();
  });

  test("a secret needs a registered repo, and delete says whether it removed one", async () => {
    await expect(saveRepoSecret(pg.db, keys, { repo: RepoFullName.parse("acme/nope"), name: "A", value: VALUE }, owner)).rejects.toThrow();
    await saveRepoSecret(pg.db, keys, { repo, name: "API_TOKEN", value: VALUE }, owner);
    expect(await deleteRepoSecret(pg.db, repo, "API_TOKEN")).toBe(true);
    expect(await deleteRepoSecret(pg.db, repo, "API_TOKEN")).toBe(false);
    expect(await listRepoSecrets(pg.db)).toEqual([]);
  });

  test("reseal moves every value to the current key, and the old key opens none afterwards", async () => {
    const old = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: "o".repeat(32) });
    await saveRepoSecret(pg.db, old, { repo, name: "API_TOKEN", value: VALUE }, owner);
    const rotated = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: "n".repeat(32), FACTORY_ENCRYPTION_KEY_PREVIOUS: "o".repeat(32) });
    expect(await resealRepoSecrets(pg.db, rotated)).toEqual({ resealed: 1, current: 0 });
    expect(await resealRepoSecrets(pg.db, rotated)).toEqual({ resealed: 0, current: 1 });
    expect(await unsealRepoSecrets(pg.db, sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: "n".repeat(32) }), repo)).toEqual([{ name: "API_TOKEN", value: VALUE }]);
    await expect(unsealRepoSecrets(pg.db, old, repo)).rejects.toThrow();
    expect((await pg.db.select().from(repoSecrets).where(eq(repoSecrets.repo, repo))).length).toBe(1);
  });
});

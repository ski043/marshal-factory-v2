import { actorOf, RepoFullName } from "@factory/core";
import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { listActivity } from "./activity";
import { migrate } from "./migrate";
import { createDatabase, type Database } from "./pool";
import { deleteRepoSecret, listRepoSecrets, resealRepoSecrets, saveRepoSecret, unsealRepoSecrets } from "./repo-secrets";
import { seedRepo } from "./repos";
import { events, repoSecrets, repos } from "./schema";
import { sealingKeysFrom } from "./sealed";
import { repoStream } from "./streams";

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
    await seedRepo(pg.db, repo);
    await seedRepo(pg.db, other);
  });

  test("a saved value is stored sealed, listed by name and time only, and opens only on the Workflow side", async () => {
    await saveRepoSecret(pg.db, keys, { repo, name: "API_TOKEN", value: VALUE, by: owner, requestId: randomUUID() });
    const listed = await listRepoSecrets(pg.db);
    expect(listed).toEqual([{ repo, name: "API_TOKEN", updatedAt: expect.any(Date) }]);
    expect(JSON.stringify(listed)).not.toContain(VALUE);
    const dump = await pg.db.execute(sql`select row_to_json(s)::text as row from repo_secrets s`);
    expect(JSON.stringify(dump.rows)).not.toContain(VALUE);
    expect(await unsealRepoSecrets(pg.db, keys, repo)).toEqual([{ name: "API_TOKEN", value: VALUE }]);
    expect(await unsealRepoSecrets(pg.db, keys, other)).toEqual([]);
  });

  test("saving a name again replaces its value and records who saved it", async () => {
    await saveRepoSecret(pg.db, keys, { repo, name: "API_TOKEN", value: VALUE, by: owner, requestId: randomUUID() });
    await saveRepoSecret(pg.db, keys, { repo, name: "API_TOKEN", value: `${VALUE}-2`, by: actorOf("owner2"), requestId: randomUUID() });
    expect(await unsealRepoSecrets(pg.db, keys, repo)).toEqual([{ name: "API_TOKEN", value: `${VALUE}-2` }]);
    expect((await pg.db.select({ by: repoSecrets.updatedBy }).from(repoSecrets))[0]?.by).toBe(actorOf("owner2"));
  });

  test("a sealed value copied to another name or repo does not open", async () => {
    await saveRepoSecret(pg.db, keys, { repo, name: "API_TOKEN", value: VALUE, by: owner, requestId: randomUUID() });
    const [row] = await pg.db.select({ sealed: repoSecrets.sealed }).from(repoSecrets);
    await pg.db.insert(repoSecrets).values([
      { repo, name: "COPIED", sealed: row!.sealed, updatedBy: owner },
      { repo: other, name: "API_TOKEN", sealed: row!.sealed, updatedBy: owner },
    ]);
    await expect(unsealRepoSecrets(pg.db, keys, repo)).rejects.toThrow();
    await expect(unsealRepoSecrets(pg.db, keys, other)).rejects.toThrow();
  });

  const remove = (name: string, requestId = randomUUID()) => deleteRepoSecret(pg.db, { repo, name, by: owner, requestId });
  const facts = () => pg.db.select({ type: events.type, payload: events.payload, key: events.idempotencyKey }).from(events).where(eq(events.stream, repoStream(repo))).orderBy(events.seq);

  test("a secret needs a registered repo, and delete says whether it removed one", async () => {
    await expect(saveRepoSecret(pg.db, keys, { repo: RepoFullName.parse("acme/nope"), name: "A", value: VALUE, by: owner, requestId: randomUUID() })).rejects.toThrow();
    await saveRepoSecret(pg.db, keys, { repo, name: "API_TOKEN", value: VALUE, by: owner, requestId: randomUUID() });
    expect(await remove("API_TOKEN")).toBe("removed");
    expect(await remove("API_TOKEN")).toBe("not_found");
    expect(await listRepoSecrets(pg.db)).toEqual([]);
  });

  test("a save and a delete each write one fact on the repo's stream naming the secret and the owner, shown in the activity log under the repo", async () => {
    const before = (await facts()).length;
    const saveId = randomUUID();
    const deleteId = randomUUID();
    expect(await saveRepoSecret(pg.db, keys, { repo, name: "API_TOKEN", value: VALUE, by: owner, requestId: saveId })).toBe("saved");
    expect(await remove("API_TOKEN", deleteId)).toBe("removed");
    expect((await facts()).slice(before)).toEqual([
      { type: "repo.secret_saved", key: `repo.secret_saved:${repo}:API_TOKEN:${saveId}`, payload: { by: owner, request_id: saveId, name: "API_TOKEN" } },
      { type: "repo.secret_removed", key: `repo.secret_removed:${repo}:API_TOKEN:${deleteId}`, payload: { by: owner, request_id: deleteId, name: "API_TOKEN" } },
    ]);
    const entries = (await listActivity(pg.db, { limit: 2 })).entries;
    expect(entries).toMatchObject([
      { subject: { kind: "repo", repo }, actor: owner, action: "removed_secret", detail: "API_TOKEN" },
      { subject: { kind: "repo", repo }, actor: owner, action: "saved_secret", detail: "API_TOKEN" },
    ]);
  });

  test("a repeated save or delete, and a delete of a secret that is not saved, write nothing", async () => {
    const saveId = randomUUID();
    const deleteId = randomUUID();
    const before = (await facts()).length;
    expect(await remove("NEVER_SAVED")).toBe("not_found");
    expect(await saveRepoSecret(pg.db, keys, { repo, name: "API_TOKEN", value: VALUE, by: owner, requestId: saveId })).toBe("saved");
    expect(await saveRepoSecret(pg.db, keys, { repo, name: "API_TOKEN", value: `${VALUE}-again`, by: owner, requestId: saveId })).toBe("repeated");
    expect(await unsealRepoSecrets(pg.db, keys, repo), "a repeated request leaves the first value").toEqual([{ name: "API_TOKEN", value: VALUE }]);
    expect(await remove("API_TOKEN", deleteId)).toBe("removed");
    expect(await remove("API_TOKEN", deleteId)).toBe("repeated");
    expect((await facts()).slice(before).map((f) => f.type)).toEqual(["repo.secret_saved", "repo.secret_removed"]);
  });

  test("no event in the log holds a secret's value or its sealed text after a save and a delete", async () => {
    const value = `tok-${randomUUID()}`;
    await saveRepoSecret(pg.db, keys, { repo, name: "API_TOKEN", value, by: owner, requestId: randomUUID() });
    const [row] = await pg.db.select({ sealed: repoSecrets.sealed }).from(repoSecrets);
    await remove("API_TOKEN");
    const log = await pg.db.execute<{ row: string }>(sql`select row_to_json(e)::text as row from events e`);
    expect(log.rows.length).toBeGreaterThan(0);
    for (const needle of [value, row!.sealed]) expect(log.rows.some((r) => r.row.includes(needle))).toBe(false);
  });

  test("reseal moves every value to the current key, and the old key opens none afterwards", async () => {
    const old = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: "o".repeat(32) });
    await saveRepoSecret(pg.db, old, { repo, name: "API_TOKEN", value: VALUE, by: owner, requestId: randomUUID() });
    const rotated = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: "n".repeat(32), FACTORY_ENCRYPTION_KEY_PREVIOUS: "o".repeat(32) });
    expect(await resealRepoSecrets(pg.db, rotated)).toEqual({ resealed: 1, current: 0 });
    expect(await resealRepoSecrets(pg.db, rotated)).toEqual({ resealed: 0, current: 1 });
    expect(await unsealRepoSecrets(pg.db, sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: "n".repeat(32) }), repo)).toEqual([{ name: "API_TOKEN", value: VALUE }]);
    await expect(unsealRepoSecrets(pg.db, old, repo)).rejects.toThrow();
    expect((await pg.db.select().from(repoSecrets).where(eq(repoSecrets.repo, repo))).length).toBe(1);
  });
});

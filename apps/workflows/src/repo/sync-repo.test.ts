import { RECIPE_PATH, RepoFullName } from "@factory/core";
import { addRepo, createDatabase, type Database, loadRepoRecipe, recipeHashOf, schema } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { prReader } from "@factory/github";
import { describeDb, FakeGitHub, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { syncRepo, type SyncRepoDeps } from "./sync-repo";

const repo = RepoFullName.parse("acme/app");
const recipe = { setup: ["bun install"], checks: { test: "bun test" } };

describeDb("syncRepo", () => {
  let database: TestDatabase;
  let pg: Database;
  let github: FakeGitHub;
  let now: Date;
  let deps: SyncRepoDeps;

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 2);
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });
  beforeEach(async () => {
    await pg.db.delete(schema.repoRecipes);
    await pg.db.delete(schema.recipes);
    await pg.db.delete(schema.repos);
    github = new FakeGitHub();
    now = new Date("2026-12-07T12:00:00Z");
    deps = { db: pg.db, prReader: async () => prReader({ appId: github.appId, privateKey: github.privateKey }, github.fetch), clock: () => now };
  });

  const tick = () => (now = new Date(now.getTime() + 60_000));

  test("records main's recipe at the sha main pointed at, and a retry converges on the same row", async () => {
    const main = github.seedRepo(repo, { [RECIPE_PATH]: JSON.stringify(recipe) });
    await addRepo(pg.db, repo);
    expect(await syncRepo(deps, { repo })).toEqual({ read: "ok", mainSha: main, recorded: true });
    expect(await syncRepo(deps, { repo })).toEqual({ read: "ok", mainSha: main, recorded: true });
    expect(await loadRepoRecipe(pg.db, repo)).toEqual({ repo, mainSha: main, readAt: now, error: null, recipe: { hash: recipeHashOf(recipe), recipe } });
    expect(await pg.db.select().from(schema.recipes)).toHaveLength(1);
    expect(github.writes(), "a read writes nothing to GitHub").toEqual([]);
  });

  test("a broken edit on main keeps the last good recipe and shows why; removing the file clears it", async () => {
    github.seedRepo(repo, { [RECIPE_PATH]: JSON.stringify(recipe) });
    await addRepo(pg.db, repo);
    await syncRepo(deps, { repo });

    tick();
    const broken = github.pushAsHuman(repo, "main", { [RECIPE_PATH]: "{ not json" });
    expect(await syncRepo(deps, { repo })).toMatchObject({ read: "invalid", mainSha: broken });
    expect(await loadRepoRecipe(pg.db, repo)).toMatchObject({ mainSha: broken, error: ".factory/setup.json is not valid JSON.", recipe: { hash: recipeHashOf(recipe) } });

    tick();
    const gone = github.seedRepo(repo, { "README.md": "no recipe" });
    expect(await syncRepo(deps, { repo })).toMatchObject({ read: "none", mainSha: gone });
    expect(await loadRepoRecipe(pg.db, repo)).toMatchObject({ mainSha: gone, error: null, recipe: null });
  });

  test("refuses a repo that is not registered, and a factory with no GitHub App, without writing", async () => {
    github.seedRepo(repo, { [RECIPE_PATH]: JSON.stringify(recipe) });
    await expect(syncRepo(deps, { repo })).rejects.toThrow("acme/app is not registered");
    await addRepo(pg.db, repo);
    await expect(syncRepo({ ...deps, prReader: async () => null }, { repo })).rejects.toThrow("no GitHub App is set up");
    expect(await loadRepoRecipe(pg.db, repo)).toBeNull();
  });

  test("an App that lost the repo fails the read instead of recording no recipe", async () => {
    github.seedRepo(repo, { [RECIPE_PATH]: JSON.stringify(recipe) });
    await addRepo(pg.db, repo);
    await syncRepo(deps, { repo });
    github.installations.delete(repo);
    tick();
    await expect(syncRepo(deps, { repo })).rejects.toThrow("returned 404");
    expect(await loadRepoRecipe(pg.db, repo)).toMatchObject({ recipe: { hash: recipeHashOf(recipe) } });
  });
});

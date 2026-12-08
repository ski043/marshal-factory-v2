import { ProvisionHash, RECIPE_PATH, RepoFullName, SandboxGroupId, type TaskName, type TaskStarter } from "@factory/core";
import { createDatabase, type Database, loadRepoRecipe, loadWarmTarget, recipeHashOf, schema, seedRepo, warmKeyFor } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { prReader } from "@factory/github";
import { describeDb, FakeGitHub, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { seedReadyBaseSnapshot } from "../dev/seed-base-snapshot";
import { syncRepo, type SyncRepoDeps } from "./sync-repo";

const repo = RepoFullName.parse("acme/app");
const recipe = { setup: ["bun install"], checks: { test: "bun test" } };

describeDb("syncRepo", () => {
  let database: TestDatabase;
  let pg: Database;
  let github: FakeGitHub;
  let now: Date;
  let deps: SyncRepoDeps;
  let starts: { task: TaskName; args: unknown[]; key: string }[];
  const base = { provisionHash: ProvisionHash.parse("b".repeat(64)), groupId: SandboxGroupId.parse("sbg-syncrepo00000000000") };

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 2);
    await seedReadyBaseSnapshot(pg, base.provisionHash, base.groupId, "snp-syncbase");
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
    starts = [];
    const tasks: TaskStarter = {
      async start(task, args, key) {
        starts.push({ task, args, key });
        return { runId: `trn-${starts.length}` };
      },
      status: async () => "running",
      cancel: async () => "canceled",
    };
    deps = { db: pg.db, prReader: async () => prReader({ appId: github.appId, privateKey: github.privateKey }, github.fetch), clock: () => now, tasks, baseTarget: async () => base };
  });

  const tick = () => (now = new Date(now.getTime() + 60_000));

  test("records main's recipe at the sha main pointed at, and a retry converges on the same row", async () => {
    const main = github.seedRepo(repo, { [RECIPE_PATH]: JSON.stringify(recipe) });
    await seedRepo(pg.db, repo);
    expect(await syncRepo(deps, { repo })).toEqual({ read: "ok", mainSha: main, recorded: true, warm: "started" });
    expect(await syncRepo(deps, { repo })).toEqual({ read: "ok", mainSha: main, recorded: true, warm: "started" });
    expect(new Set(starts.map((s) => s.key)).size, "a retry starts the same build key, which Render answers with the first run").toBe(1);
    expect(await loadRepoRecipe(pg.db, repo)).toEqual({ repo, mainSha: main, readAt: now, error: null, recipe: { hash: recipeHashOf(recipe), recipe } });
    expect(await pg.db.select().from(schema.recipes)).toHaveLength(1);
    expect(github.writes(), "a read writes nothing to GitHub").toEqual([]);
  });

  test("a broken edit on main keeps the last good recipe and shows why; removing the file clears it", async () => {
    github.seedRepo(repo, { [RECIPE_PATH]: JSON.stringify(recipe) });
    await seedRepo(pg.db, repo);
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
    await seedRepo(pg.db, repo);
    await expect(syncRepo({ ...deps, prReader: async () => null }, { repo })).rejects.toThrow("no GitHub App is set up");
    expect(await loadRepoRecipe(pg.db, repo)).toBeNull();
  });

  test("an App that lost the repo fails the read instead of recording no recipe", async () => {
    github.seedRepo(repo, { [RECIPE_PATH]: JSON.stringify(recipe) });
    await seedRepo(pg.db, repo);
    await syncRepo(deps, { repo });
    github.installations.delete(repo);
    tick();
    await expect(syncRepo(deps, { repo })).rejects.toThrow("returned 404");
    expect(await loadRepoRecipe(pg.db, repo)).toMatchObject({ recipe: { hash: recipeHashOf(recipe) } });
  });

  const warmKeyNow = async () => {
    const target = await loadWarmTarget(pg.db, repo);
    if (!target) throw new Error("no warm target");
    return warmKeyFor({ ...base, recipeHash: target.recipeHash, warmFiles: target.warmFiles });
  };
  const builds = () => starts.filter((s) => s.task === "buildWarmSnapshot");

  test("the warm key ignores a push of unrelated files and moves with a lockfile or a recipe change, each starting one build", async () => {
    github.seedRepo(repo, { [RECIPE_PATH]: JSON.stringify(recipe), "bun.lock": "lock 1\n", "src/a.ts": "a\n" });
    await seedRepo(pg.db, repo);
    await syncRepo(deps, { repo });
    const first = await warmKeyNow();
    expect(builds().map((s) => s.args)).toEqual([[{ repo }]]);
    expect(builds()[0]?.key).toContain(`buildWarmSnapshot:${repo}:${first.slice(0, 12)}:`);

    tick();
    github.pushAsHuman(repo, "main", { "src/a.ts": "a2\n", "README.md": "docs\n" });
    await syncRepo(deps, { repo });
    expect(await warmKeyNow(), "unrelated files leave the key alone").toBe(first);

    tick();
    github.pushAsHuman(repo, "main", { "bun.lock": "lock 2\n" });
    await syncRepo(deps, { repo });
    const relocked = await warmKeyNow();
    expect(relocked, "a lockfile change moves the key").not.toBe(first);

    tick();
    github.pushAsHuman(repo, "main", { [RECIPE_PATH]: JSON.stringify({ ...recipe, setup: ["bun install --frozen-lockfile"] }) });
    await syncRepo(deps, { repo });
    expect(await warmKeyNow(), "a recipe change moves the key").not.toBe(relocked);
    expect(new Set(builds().map((s) => s.key.split(":")[2])).size, "one build key per distinct warm key").toBe(3);
  });

  test("a repo whose tree GitHub lists only in part keys its warm snapshot by main's sha", async () => {
    const main = github.seedRepo(repo, { [RECIPE_PATH]: JSON.stringify(recipe), "bun.lock": "lock\n" });
    await seedRepo(pg.db, repo);
    github.treeListingLimit = 1;
    try {
      await syncRepo(deps, { repo });
    } finally {
      github.treeListingLimit = Number.POSITIVE_INFINITY;
    }
    expect(await loadWarmTarget(pg.db, repo)).toMatchObject({ warmFiles: `truncated:${main}` });
  });

  test("a repo with no recipe has no warm target and starts no build", async () => {
    github.seedRepo(repo, { "bun.lock": "lock\n" });
    await seedRepo(pg.db, repo);
    expect(await syncRepo(deps, { repo })).toMatchObject({ read: "none", warm: null });
    expect(await loadWarmTarget(pg.db, repo)).toBeNull();
    expect(builds()).toEqual([]);
  });
});

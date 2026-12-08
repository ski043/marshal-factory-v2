import { RepoFullName } from "@factory/core";
import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { migrate } from "./migrate";
import { createDatabase, type Database } from "./pool";
import { addRepo, disableRepos, isEnabledRepo, listRepos, seedRepo, setRepoEnabled } from "./repos";
import { repos } from "./schema";

const CLI = fileURLToPath(new URL("./cli.ts", import.meta.url));
const run = promisify(execFile);

describeDb("the repo registry on Postgres", () => {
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

  test("seedRepo registers a repo enabled at auto, and a second seed leaves a changed row as it is", async () => {
    const repo = RepoFullName.parse("acme/seeded");
    await seedRepo(pg.db, repo);
    expect(await listRepos(pg.db)).toEqual([{ fullName: repo, enabled: true, autonomy: "auto" }]);
    await pg.db.update(repos).set({ enabled: false, autonomy: "off" });
    await seedRepo(pg.db, repo);
    expect(await listRepos(pg.db)).toEqual([{ fullName: repo, enabled: false, autonomy: "off" }]);
    await pg.db.delete(repos);
  });

  test("isEnabledRepo is true only for a registered repo that is enabled", async () => {
    await pg.db.insert(repos).values([
      { fullName: RepoFullName.parse("acme/on") },
      { fullName: RepoFullName.parse("acme/off"), enabled: false },
    ]);
    expect(await isEnabledRepo(pg.db, RepoFullName.parse("acme/on"))).toBe(true);
    expect(await isEnabledRepo(pg.db, RepoFullName.parse("acme/off"))).toBe(false);
    expect(await isEnabledRepo(pg.db, RepoFullName.parse("acme/unknown"))).toBe(false);
    await pg.db.delete(repos);
  });

  test("addRepo registers a repo enabled, and adding it again enables it and keeps its autonomy", async () => {
    const repo = RepoFullName.parse("acme/added");
    await addRepo(pg.db, repo);
    await addRepo(pg.db, repo);
    expect(await listRepos(pg.db)).toEqual([{ fullName: repo, enabled: true, autonomy: "auto" }]);
    await pg.db.update(repos).set({ enabled: false, autonomy: "trial" });
    await addRepo(pg.db, repo);
    expect(await listRepos(pg.db)).toEqual([{ fullName: repo, enabled: true, autonomy: "trial" }]);
    await pg.db.delete(repos);
  });

  test("setRepoEnabled flips a registered repo and reports an unregistered one", async () => {
    const repo = RepoFullName.parse("acme/flip");
    await addRepo(pg.db, repo);
    expect(await setRepoEnabled(pg.db, repo, false)).toBe(true);
    expect(await isEnabledRepo(pg.db, repo)).toBe(false);
    expect(await setRepoEnabled(pg.db, repo, true)).toBe(true);
    expect(await isEnabledRepo(pg.db, repo)).toBe(true);
    expect(await setRepoEnabled(pg.db, RepoFullName.parse("acme/unknown"), true)).toBe(false);
    expect(await listRepos(pg.db), "an unknown repo is not registered by enabling it").toEqual([{ fullName: repo, enabled: true, autonomy: "auto" }]);
    await pg.db.delete(repos);
  });

  test("disableRepos disables only registered, enabled repos, and a second call converges", async () => {
    const [on, off, other] = ["acme/on", "acme/off", "acme/other"].map((name) => RepoFullName.parse(name)) as [RepoFullName, RepoFullName, RepoFullName];
    await pg.db.insert(repos).values([{ fullName: on }, { fullName: off, enabled: false }, { fullName: other }]);
    const lost = [RepoFullName.parse("Acme/On"), off, RepoFullName.parse("acme/unregistered")];
    expect(await disableRepos(pg.db, lost)).toEqual([on]);
    expect(await disableRepos(pg.db, lost)).toEqual([]);
    expect(await disableRepos(pg.db, [])).toEqual([]);
    expect((await listRepos(pg.db)).map((r) => [r.fullName, r.enabled])).toEqual([
      [off, false],
      [on, false],
      [other, true],
    ]);
    await pg.db.delete(repos);
  });

  test("db:migrate registers FACTORY_DEMO_REPO, and a second deploy registers it once", async () => {
    const env = { ...process.env, DATABASE_URL: database.url, FACTORY_DEMO_REPO: "acme/deployed" };
    await run("bun", [CLI, "migrate"], { env });
    await run("bun", [CLI, "migrate"], { env });
    expect(await listRepos(pg.db)).toEqual([{ fullName: RepoFullName.parse("acme/deployed"), enabled: true, autonomy: "auto" }]);

    const { FACTORY_DEMO_REPO: _, ...unset } = env;
    expect((await run("bun", [CLI, "migrate"], { env: unset })).stdout).toBe("migrations applied\n");
    await pg.db.delete(repos);
  });
});

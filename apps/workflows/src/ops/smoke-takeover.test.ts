import { RepoFullName, type TaskStarter } from "@factory/core";
import { claimJob, createDatabase, type Database, jobStream, readStream, schema, seedRepo } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { describeDb, freshDatabase, NO_LIMIT, started, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { SmokeTakeoverInput, smokeTakeover } from "./smoke-takeover";

describeDb("smokeTakeover on Postgres", () => {
  let database: TestDatabase;
  let pg: Database;

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 4);
    await seedRepo(pg.db, RepoFullName.parse("acme/web"));
    await pg.db.insert(schema.users).values({ id: "owner1", name: "Octo Cat", email: "octocat@example.test", githubLogin: "octocat" });
    await pg.db.insert(schema.accounts).values({ id: "acc1", userId: "owner1", providerId: "github", accountId: "583231" });
    await pg.db.insert(schema.ownerBinding).values({ githubId: "583231", githubLogin: "octocat" });
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  const tasks: TaskStarter = { start: async () => ({ runId: "trn-x" }), status: async () => "succeeded", cancel: async () => "canceled" };

  test("smokeTakeover takes over and hands back with a note as the owner, through the page's path, and prints jobActions and the driver", async () => {
    const c = started(await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Add a README", repo: RepoFullName.parse("acme/web"), claimedBy: "ops" }, NO_LIMIT));
    const took = await smokeTakeover(pg.db, tasks, SmokeTakeoverInput.parse({ job: c.job, action: "take_over" }));
    expect(took).toMatchObject({ job: c.job, action: "take_over", ok: true, kicked: true, driver: { by: "user:owner1" } });
    expect(took.actions).toMatchObject({ takeOver: true, handBack: true, steer: true });

    const back = await smokeTakeover(pg.db, tasks, SmokeTakeoverInput.parse({ job: c.job, action: "hand_back", note: "Use the v2 API." }));
    expect(back).toMatchObject({ ok: true, driver: null, actions: { handBack: { no: "not_held" }, takeOver: true } });
    const facts = await readStream(pg.db, jobStream(c.job));
    expect(facts.filter((e) => e.type === "driver.changed").map((e) => (e.payload as { how: string }).how)).toEqual(["take_over", "hand_back"]);
    expect(facts.filter((e) => e.type === "control.requested").map((e) => e.payload)).toEqual([expect.objectContaining({ kind: "steer", text: "Use the v2 API.", by: "user:owner1" })]);
    expect(() => SmokeTakeoverInput.parse({ job: c.job, action: "take_over", note: "x" }), "a take over takes no note").toThrow();
  });
});

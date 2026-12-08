import { RepoFullName, type TaskStarter } from "@factory/core";
import { claimJob, createDatabase, type Database, schema, seedRepo } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { describeDb, freshDatabase, NO_LIMIT, started, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { SmokeRetryInput, smokeRetry } from "./smoke-retry";
import { moveStageNow } from "@factory/db/testing";

describeDb("smokeRetry on Postgres", () => {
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

  test("a retry with a crash point kicks the reactor under the intent's key with the crash point in its ops", async () => {
    const c = started(await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Retry me", repo: RepoFullName.parse("acme/web"), claimedBy: "ops" }, NO_LIMIT));
    await pg.db.transaction((tx) => moveStageNow(tx, c.job, { stage: "failed", eventId: `stop:${c.job}#1` }));
    const starts: { task: string; args: unknown[]; key: string }[] = [];
    const tasks: TaskStarter = { start: async (task, args, key) => (starts.push({ task, args, key }), { runId: "trn-1" }), status: async () => "running", cancel: async () => "canceled" };

    expect(() => SmokeRetryInput.parse({ job: c.job, crashAt: "after-upload" }), "a crash point the reactor does not know").toThrow();
    const requestId = randomUUID();
    expect(await smokeRetry(pg.db, tasks, SmokeRetryInput.parse({ job: c.job, note: "again", crashAt: "after-close-comment", requestId }))).toMatchObject({ ok: true, kicked: true });
    expect(starts).toEqual([{ task: "advanceJob", args: [{ job: c.job, ops: { crashAt: "after-close-comment" } }], key: `advanceJob:${c.job}:intent:${requestId}` }]);
  });
});

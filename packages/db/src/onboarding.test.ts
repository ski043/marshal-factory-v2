import { type JobId, onboardingJobId, onboardingTask, RepoFullName } from "@factory/core";
import { describeDb, freshDatabase, NO_LIMIT, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { claimJob } from "./jobs";
import { migrate } from "./migrate";
import { newestOnboardingJob, newestOnboardingJobs } from "./onboarding";
import { createDatabase, type Database } from "./pool";
import { seedRepo } from "./repos";
import { moveStageNow } from "./testing";

const web = RepoFullName.parse("acme/onboard-web");
const api = RepoFullName.parse("acme/onboard-api");

describeDb("onboarding reads", () => {
  let database: TestDatabase;
  let pg: Database;

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 2);
    for (const repo of [web, api]) await seedRepo(pg.db, repo);
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  const claim = async (repo: RepoFullName, generation: number) => {
    const id = onboardingJobId(repo, generation);
    await claimJob(pg.db, { source: "onboarding", externalId: id.slice("onboarding:".length), task: onboardingTask(repo), repo, claimedBy: "factory" }, NO_LIMIT);
    return id;
  };
  const merge = (job: JobId) => pg.db.transaction((tx) => moveStageNow(tx, job, { stage: "merged", eventId: `merged:${randomUUID()}` }));

  test("read the newest generation per repo, for every repo and for one", async () => {
    expect(await newestOnboardingJobs(pg.db)).toEqual(new Map());
    expect(await newestOnboardingJob(pg.db, web)).toBeNull();

    const first = await claim(web, 1);
    await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Other work", repo: web, claimedBy: "test" }, NO_LIMIT);
    expect([...(await newestOnboardingJobs(pg.db))], "work jobs are not onboarding").toEqual([[web, expect.objectContaining({ id: first, stage: "queued", pr: null })]]);
    expect(await newestOnboardingJob(pg.db, web)).toMatchObject({ id: first, stage: "queued", stageAt: expect.any(Date), attempt: 1 });

    await merge(first);
    expect(await newestOnboardingJob(pg.db, web)).toMatchObject({ id: first, stage: "merged" });

    const tenth = await claim(web, 10);
    await claim(web, 2);
    const apiFirst = await claim(api, 1);
    const listed = await newestOnboardingJobs(pg.db);
    expect(listed.get(web), "generation 10 is newer than 2, whatever the text order").toMatchObject({ id: tenth, stage: "queued", attempt: 1 });
    expect(listed.get(api)).toMatchObject({ id: apiFirst });
    expect(await newestOnboardingJob(pg.db, web)).toMatchObject({ id: tenth });
    expect(await newestOnboardingJob(pg.db, api)).toMatchObject({ id: apiFirst });
  });
});

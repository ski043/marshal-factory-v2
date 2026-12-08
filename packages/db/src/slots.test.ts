import { actorOf, DEFAULT_REPO_POLICY, RepoFullName } from "@factory/core";
import { describeDb, freshDatabase, NO_LIMIT, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { type Claimed, claimJob } from "./jobs";
import { loadJobProgress } from "./job-progress";
import { migrate } from "./migrate";
import { createDatabase, type Database } from "./pool";
import { seedRepo, setRepoPolicy } from "./repos";
import { jobsWaitingForSlot, otherLiveJobs, requestTurn } from "./requests";

const A = RepoFullName.parse("acme/capped");
const B = RepoFullName.parse("acme/open");

describeDb("per-repo caps on Postgres", () => {
  let database: TestDatabase;
  let pg: Database;
  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 4);
    await seedRepo(pg.db, A);
    await seedRepo(pg.db, B);
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  const capA = (maxRunning: number | null) => setRepoPolicy(pg.db, { repo: A, next: { ...DEFAULT_REPO_POLICY, maxRunning }, by: actorOf("owner"), requestId: randomUUID() });
  const claim = (repo: RepoFullName, max: number) => claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: `Work in ${repo}`, repo, claimedBy: "owner" }, max);
  const requestStart = (c: Claimed, max: number) =>
    pg.db.transaction((tx) => requestTurn(tx, { job: { id: c.job }, attempt: { n: c.attempt, version: 1 } }, { kind: "start", cause: { kind: "start" }, prompt: "Start", model: null, resume: "previous" }, max));
  const slotOf = async (c: Claimed, max: number) => (await loadJobProgress(pg.db, c.job, max)).capacity;

  test("a cap of 1 holds a second job of repo A back while a job of repo B starts, and raising the cap frees it", async () => {
    expect(await capA(1)).toBe("changed");
    const a1 = await claim(A, NO_LIMIT);
    expect(a1.turn, "repo A's one slot").not.toBeNull();
    const a2 = await claim(A, NO_LIMIT);
    expect(a2.turn, "repo A is at its cap").toBeNull();
    const b1 = await claim(B, NO_LIMIT);
    expect(b1.turn, "repo B has no cap of its own").not.toBeNull();

    expect(await jobsWaitingForSlot(pg.db, NO_LIMIT), "a freed global slot kicks no job of a full repo").not.toContain(a2.job);
    expect(await slotOf(a2, NO_LIMIT), "the reactor sees the same full slot").toBe("full");
    expect(await requestStart(a2, NO_LIMIT)).toEqual({ kind: "no_slot" });

    expect(await capA(2)).toBe("changed");
    expect(await jobsWaitingForSlot(pg.db, NO_LIMIT)).toContain(a2.job);
    expect(await slotOf(a2, NO_LIMIT)).toBe("free");
    expect(await requestStart(a2, NO_LIMIT)).toMatchObject({ kind: "requested", n: 1 });
  });

  test("an older waiter held by its repo's cap does not hold back a younger job of another repo at the global cap", async () => {
    const [C, D] = [RepoFullName.parse("acme/capped-too"), RepoFullName.parse("acme/open-too")] as const;
    await seedRepo(pg.db, C);
    await seedRepo(pg.db, D);
    const capC = (maxRunning: number | null) => setRepoPolicy(pg.db, { repo: C, next: { ...DEFAULT_REPO_POLICY, maxRunning }, by: actorOf("owner"), requestId: randomUUID() });
    expect(await capC(1)).toBe("changed");
    expect((await claim(C, NO_LIMIT)).turn, "repo C's one slot").not.toBeNull();
    const older = await claim(C, NO_LIMIT);
    expect(older.turn, "repo C is at its cap").toBeNull();

    const max = (await otherLiveJobs(pg.db, null)) + 1;
    const younger = await claim(D, max);
    expect(younger.turn, "the one free global slot goes past the capped waiter").not.toBeNull();
    expect(await slotOf(older, max + 1), "with another free global slot repo C is still full").toBe("full");

    expect(await capC(null)).toBe("changed");
    expect(await jobsWaitingForSlot(pg.db, max + 1), "without a repo cap the older job takes the next free slot").toEqual([older.job]);
    expect(await slotOf(older, max), "at the global cap it waits like any job").toBe("full");
  });
});

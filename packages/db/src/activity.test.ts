import { actorOf, AS_FACTORY, githubActor, linearActor, RepoFullName } from "@factory/core";
import { HUMAN_TYPES } from "@factory/events";
import { describeDb, freshDatabase, NO_LIMIT, started, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { type ActivityEntry, activityQuery, listActivity, newestActivity } from "./activity";
import { inviteMember, joinMember, removeMember } from "./members";
import { ownerPrincipal, principalOfGitHubUser, resolveActors } from "./actors";
import { recordIntent } from "./intents";
import { claimJob } from "./jobs";
import { migrate } from "./migrate";
import { createDatabase, type Database } from "./pool";
import { seedRepo } from "./repos";
import { accounts, ownerBinding, users } from "./schema";
import { OWNERS } from "./store";

describe("the activity catalog", () => {
  test("every event type owned by recordIntent has an ACTIVITY row", () => {
    const intents = [...OWNERS].filter(([, owner]) => owner === "recordIntent").map(([type]) => type);
    expect(intents.length).toBeGreaterThan(0);
    for (const type of intents) expect(HUMAN_TYPES as readonly string[], type).toContain(type);
  });

  test("every repo fact a person causes is activity", () => {
    const repoWriters = new Set(["setRepoPolicy", "addRepo", "setRepoEnabled", "saveRepoSecret", "deleteRepoSecret"]);
    const types = [...OWNERS].filter(([, owner]) => repoWriters.has(owner)).map(([type]) => type);
    expect(types).toHaveLength(5);
    for (const type of types) expect(HUMAN_TYPES as readonly string[], type).toContain(type);
  });

  test("every seat fact is activity", () => {
    for (const type of ["member.invited", "member.joined", "member.removed"]) expect(HUMAN_TYPES as readonly string[]).toContain(type);
  });
});

const subjectOf = (e: ActivityEntry) => (e.subject.kind === "job" ? e.subject.job : e.subject.kind === "member" ? `member ${e.subject.login}` : "settings");

describeDb("activity on Postgres", () => {
  let database: TestDatabase;
  let pg: Database;
  const OWNER = actorOf("owner1");

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 4);
    await seedRepo(pg.db, RepoFullName.parse("acme/web"));
    await pg.db.insert(users).values({ id: "owner1", name: "Octo Cat", email: "octocat@example.test", githubLogin: "octocat" });
    await pg.db.insert(accounts).values({ id: "acc1", userId: "owner1", providerId: "github", accountId: "583231" });
    await pg.db.insert(ownerBinding).values({ githubId: "583231", githubLogin: "octocat" });
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  const file = async (task: string, by: string) =>
    started(await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task, repo: RepoFullName.parse("acme/web"), claimedBy: by }, NO_LIMIT));

  test("listActivity pages newest first across jobs, and the plan uses the partial index", async () => {
    const a = await file("Add a README", "octocat");
    const b = await file("Fix the footer", OWNER);
    expect(await recordIntent(pg.db, { actor: OWNER, role: "owner" }, a.job, { kind: "steer", text: "Use tabs.", requestId: randomUUID() })).toMatchObject({ ok: true });
    expect(await recordIntent(pg.db, { actor: OWNER, role: "owner" }, b.job, { kind: "interrupt", requestId: randomUUID() })).toMatchObject({ ok: true });
    expect(await recordIntent(pg.db, { actor: OWNER, role: "owner" }, a.job, { kind: "stop", requestId: randomUUID(), reason: "owner" })).toMatchObject({ ok: true });

    const first = await listActivity(pg.db, { limit: 3 });
    const row = (e: ActivityEntry) => [subjectOf(e), e.action, e.actor];
    expect(first.entries.map(row)).toEqual([
      [a.job, "stopped", OWNER],
      [b.job, "interrupted", OWNER],
      [a.job, "steered", OWNER],
    ]);
    expect(first.next).not.toBeNull();
    const second = await listActivity(pg.db, { before: first.next!, limit: 3 });
    expect(second.entries.map(row)).toEqual([
      [b.job, "filed", OWNER],
      [a.job, "filed", "octocat"],
    ]);
    expect(second.next).toBeNull();
    expect(new Set([...first.actors, ...second.actors])).toEqual(new Set([OWNER, "octocat"]));

    const plan = await pg.db.transaction(async (tx) => {
      await tx.execute(sql`set local enable_seqscan = off`);
      const { rows } = await tx.execute<{ "QUERY PLAN": string }>(sql`explain ${activityQuery({ limit: 50 })}`);
      return rows.map((r) => r["QUERY PLAN"]).join("\n");
    });
    expect(plan).toContain("events_activity");
  });

  test("the factory's stop of a closed PR is neither listed nor the newest activity", async () => {
    const c = await file("Close me on GitHub", OWNER);
    const before = await newestActivity(pg.db);
    expect(await recordIntent(pg.db, AS_FACTORY, c.job, { kind: "stop", requestId: null, reason: "pr_closed" })).toMatchObject({ ok: true });
    expect(await newestActivity(pg.db)).toBe(before);
    const page = await listActivity(pg.db, { limit: 1 });
    expect(page.entries.map((e) => [subjectOf(e), e.action])).toEqual([[c.job, "filed"]]);
  });

  test("a seat's invite, join and removal are listed under the login, with no job", async () => {
    const invited = await inviteMember(pg.db, { login: "Hubot", by: OWNER, requestId: randomUUID(), ownerLogin: "octocat", now: new Date() });
    expect(invited.kind).toBe("invited");
    expect(await joinMember(pg.db, { login: "hubot", githubId: "480938", githubLogin: "Hubot", atVersion: 1 })).toBe("joined");
    expect(await removeMember(pg.db, { login: "hubot", by: OWNER, requestId: randomUUID(), now: new Date() })).toMatchObject({ kind: "removed", was: "member" });
    const page = await listActivity(pg.db, { limit: 3 });
    expect(page.entries.map((e) => [subjectOf(e), e.action, e.actor])).toEqual([
      ["member hubot", "removed", OWNER],
      ["member hubot", "joined", "Hubot"],
      ["member hubot", "invited", OWNER],
    ]);
  });

  test("resolveActors leaves a legacy login as written, and shows a GitHub actor as @login", async () => {
    const outsider = githubActor(4242, "outside-dev");
    expect(await resolveActors(pg.db, [OWNER, "hubot", "factory", actorOf("gone"), outsider])).toEqual({
      [OWNER]: "octocat",
      hubot: "hubot",
      factory: "factory",
      "user:gone": "user:gone",
      [outsider]: "@outside-dev",
    });
  });

  test("resolveActors shows a Linear actor as <name> (Linear) with no read", async () => {
    const linear = linearActor("2b9c6c3e-4f1a-4b8e-9d2c-7a1e5f3b8c10", "Jan Marshal");
    expect(await resolveActors(pg.db, [linear])).toEqual({ [linear]: "Jan-Marshal (Linear)" });
  });

  test("ownerPrincipal is the bound owner's user, the one ops tasks act as", async () => {
    expect(await ownerPrincipal(pg.db)).toEqual({ id: "owner1", actor: OWNER, login: "octocat", role: "owner" });
  });

  test("a GitHub user id finds the principal whose account links it, and no one else", async () => {
    expect(await principalOfGitHubUser(pg.db, 583231)).toEqual({ id: "owner1", actor: OWNER, login: "octocat", role: "owner" });
    expect(await principalOfGitHubUser(pg.db, 4242)).toBeNull();
  });

  test("an active member's GitHub id finds that member with member rights, until the seat is removed", async () => {
    await pg.db.insert(users).values({ id: "mona1", name: "Mona", email: "mona@example.test", githubLogin: "monalisa" });
    await pg.db.insert(accounts).values({ id: "acc-mona", userId: "mona1", providerId: "github", accountId: "583999" });
    expect(await principalOfGitHubUser(pg.db, 583999), "a linked account with no seat is no one").toBeNull();
    expect((await inviteMember(pg.db, { login: "monalisa", by: OWNER, requestId: randomUUID(), ownerLogin: "octocat", now: new Date() })).kind).toBe("invited");
    expect(await joinMember(pg.db, { login: "monalisa", githubId: "583999", githubLogin: "monalisa", atVersion: 1 })).toBe("joined");
    expect(await principalOfGitHubUser(pg.db, 583999)).toEqual({ id: "mona1", actor: actorOf("mona1"), login: "monalisa", role: "member" });
    await removeMember(pg.db, { login: "monalisa", by: OWNER, requestId: randomUUID(), now: new Date() });
    expect(await principalOfGitHubUser(pg.db, 583999)).toBeNull();
  });
});


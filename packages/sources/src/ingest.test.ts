import { actorOf, githubActor, jobIdOf, RepoFullName, type RunStatus, type SourceRef, type TaskStarter } from "@factory/core";
import { createDatabase, type Database, schema, seedRepo } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { prReader } from "@factory/github";
import { describeDb, FakeGitHub, type FakeRepoRole, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { githubIssues } from "./github-issues";
import { githubLink } from "./github-link";
import { ingest, type IngestDeps } from "./ingest";

function recordingTasks(): TaskStarter & { keys: string[] } {
  const keys: string[] = [];
  return {
    keys,
    start: async (_task, _args, key) => {
      keys.push(key);
      return { runId: `trn-${keys.length}` };
    },
    status: async (): Promise<RunStatus> => "running",
    cancel: async () => "canceled" as const,
  };
}

const repo = RepoFullName.parse("acme/web");
const unregistered = RepoFullName.parse("acme/unknown");
const disabled = RepoFullName.parse("acme/archived");
const OWNER_GITHUB_ID = 583231;
const alice = { id: 101, login: "alice" };

describeDb("ingest a GitHub issue", () => {
  let database: TestDatabase;
  let pg: Database;
  const github = new FakeGitHub();
  for (const r of [repo, unregistered, disabled]) github.installations.set(r, 1);

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 4);
    await seedRepo(pg.db, repo);
    await pg.db.insert(schema.repos).values({ fullName: disabled, enabled: false });
    await pg.db.insert(schema.users).values({ id: "owner1", name: "Octo Cat", email: "octocat@example.test", githubLogin: "octocat" });
    await pg.db.insert(schema.accounts).values({ id: "acc1", userId: "owner1", providerId: "github", accountId: String(OWNER_GITHUB_ID) });
    await pg.db.insert(schema.ownerBinding).values({ githubId: String(OWNER_GITHUB_ID), githubLogin: "octocat" });
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  const deps = (tasks = recordingTasks()): IngestDeps & { tasks: () => Promise<typeof tasks> } => ({
    db: pg.db,
    tasks: async () => tasks,
    maxRunning: 1_000,
    links: { github: githubLink(prReader({ appId: github.appId, privateKey: github.privateKey }, github.fetch), pg.db) },
  });

  /** The issue as the webhook saw it, filed by `by` with `role` on the repo. */
  function labeled(r: RepoFullName, number: number, role: FakeRepoRole, by = alice) {
    github.setRole(r, by.login, role);
    const event = githubIssues.parse({ kind: "label", added: true, label: "factory", repo: r, number, title: "as delivered", body: "", isPr: false, sender: { ...by, bot: false } });
    if (event.kind !== "file") throw new Error("expected a file event");
    return event;
  }

  const jobOf = async (ref: SourceRef) => (await pg.db.select().from(schema.jobs).where(eq(schema.jobs.id, jobIdOf(ref))))[0];
  const claimedBy = async (ref: SourceRef) =>
    (await pg.db.select({ source: schema.events.source }).from(schema.events).where(and(eq(schema.events.job, jobIdOf(ref)), eq(schema.events.type, "job.claimed")))).map((e) => e.source);
  const commentsOn = (number: number) => github.comments.filter((c) => c.number === number);

  test("a labeled issue is claimed in its own repo with the issue's current text, as the GitHub user who labeled it, once", async () => {
    github.seedIssue(repo, 101, { title: "Fix the login bug", body: "The login page answers 500." });
    const event = labeled(repo, 101, "write");
    const tasks = recordingTasks();
    const first = await ingest(deps(tasks), event);
    expect(first).toEqual({ kind: "claimed", job: jobIdOf(event.ref) });
    expect(await jobOf(event.ref)).toMatchObject({ repo, title: "Fix the login bug", task: "Fix the login bug\n\nThe login page answers 500." });
    expect(await claimedBy(event.ref)).toEqual([githubActor(alice.id, alice.login)]);

    expect(await ingest(deps(tasks), event), "a retried task converges on the same job").toEqual(first);
    expect(await claimedBy(event.ref)).toHaveLength(1);
    expect(new Set(tasks.keys).size).toBe(1);
    expect(commentsOn(101)).toEqual([]);
  });

  test("a linked factory user files as that user", async () => {
    github.seedIssue(repo, 102);
    const event = labeled(repo, 102, "admin", { id: OWNER_GITHUB_ID, login: "octocat" });
    expect(await ingest(deps(), event)).toMatchObject({ kind: "claimed" });
    expect(await claimedBy(event.ref)).toEqual([actorOf("owner1")]);
  });

  test.each([
    ["not registered", unregistered, 103],
    ["disabled", disabled, 104],
  ])("a repo that is %s gets one refusal comment across two deliveries, and no job", async (_name, r, number) => {
    github.seedIssue(r, number);
    const event = labeled(r, number, "admin");
    const tasks = recordingTasks();
    expect(await ingest(deps(tasks), event)).toEqual({ kind: "refused", ref: event.ref, reason: "repo_unavailable" });
    expect(await ingest(deps(tasks), event)).toEqual({ kind: "refused", ref: event.ref, reason: "repo_unavailable" });
    expect(commentsOn(number)).toEqual([expect.objectContaining({ type: "Bot", body: expect.stringContaining(`The factory does not work on ${r}.`) })]);
    expect(github.writes().filter((w) => w.path.includes(`/issues/`)).map((w) => w.method), "the second delivery edits the first comment").toContain("PATCH");
    expect(await jobOf(event.ref)).toBeUndefined();
    expect(tasks.keys).toEqual([]);
  });

  test("a refusal behind a busy thread's first page of comments is edited, not posted again", async () => {
    const number = 120;
    github.seedIssue(unregistered, number);
    const event = labeled(unregistered, number, "admin");
    for (let i = 0; i < 150; i++) github.comments.push({ id: 90_000 + i, number, body: `chatter ${i}`, type: "User" });
    await ingest(deps(), event);
    await ingest(deps(), event);
    expect(commentsOn(number).filter((c) => c.type === "Bot")).toHaveLength(1);
  });

  test.each<[string, FakeRepoRole, { id: number; login: string }, number]>([
    ["triage", "triage", { id: 202, login: "triager" }, 105],
    ["read, even linked to the owner,", "read", { id: OWNER_GITHUB_ID, login: "octocat" }, 106],
  ])("a filer with %s on the repo gets one not_permitted comment and no job", async (_name, role, by, number) => {
    github.seedIssue(repo, number);
    const event = labeled(repo, number, role, by);
    expect(await ingest(deps(), event)).toEqual({ kind: "refused", ref: event.ref, reason: "not_permitted" });
    await ingest(deps(), event);
    expect(commentsOn(number)).toEqual([expect.objectContaining({ body: expect.stringContaining(`Only people with write access to ${repo}`) })]);
    expect(await jobOf(event.ref)).toBeUndefined();
  });

  test.each([
    ["unlabeled", { labels: ["bug"] }, 107],
    ["closed", { state: "closed" as const }, 108],
  ])("an issue already %s by the time the task reads it is not claimed", async (_name, now, number) => {
    github.seedIssue(repo, number, now);
    const event = labeled(repo, number, "write");
    expect(await ingest(deps(), event)).toEqual({ kind: "dropped", why: "withdrawn" });
    expect(await jobOf(event.ref)).toBeUndefined();
    expect(commentsOn(number)).toEqual([]);
  });
});

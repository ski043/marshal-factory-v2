import { actorOf, agentQuestionId, DEFAULT_SETTINGS, controlKindOf, githubActor, jobIdOf, RepoFullName, reportMoveId, type RunStatus, SandboxId, SnapshotId, type SourceRef, type TaskStarter } from "@factory/core";
import { appendTurnLines, claimJob, createDatabase, type Database, loadTurnProgress, moveStage, readStream, recordIntent, recordTurnFact, schema, seedRepo, type TurnFact } from "@factory/db";
import type { ParsedLine } from "@factory/events";
import { migrate } from "@factory/db/migrate";
import { prReader } from "@factory/github";
import { describeDb, FakeGitHub, type FakeRepoRole, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { admits } from "./admits";
import { githubIssues } from "./github-issues";
import { uuidOf } from "./ids";
import { githubLink } from "./github-link";
import { ingest, type IngestDeps } from "./ingest";
import { moveStageNow } from "@factory/db/testing";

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
    settings: { ...DEFAULT_SETTINGS, maxRunning: 1_000 },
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

  const sandboxId = SandboxId.parse("sbx-ingest");
  const started: TurnFact[] = [
    { kind: "sandbox_reserved", name: "fx-ingest", recipeHash: null },
    { kind: "sandbox_attached", name: "fx-ingest", sandboxId, snapshotId: SnapshotId.parse("snp-ingest"), credential: "proxy" },
    { kind: "workspace_prepared", path: "/workspace/ingest", baseSha: "e".repeat(40), mode: "clone" },
    { kind: "turn_started", runId: "trn-turn", sandboxId, deadline: new Date(Date.now() + 3_600_000), credential: "proxy" },
  ];

  /** A job filed from issue `number`, its first turn running. */
  async function running(number: number) {
    github.seedIssue(repo, number);
    const claimed = await claimJob(pg.db, { source: "github", externalId: `${repo}#${number}`, task: "Fix it", repo, claimedBy: githubActor(alice.id, alice.login), harness: "claude", model: null }, 1_000);
    const turn = claimed.turn!;
    for (const fact of started) expect(await recordTurnFact(pg.db, await loadTurnProgress(pg.db, turn), fact)).toBe("recorded");
    return { job: claimed.job, turn, ref: { source: "github", repo, number } as const };
  }

  /** A job waiting on the agent's question "Which name?" with options max_items and limit. */
  async function waiting(number: number) {
    const r = await running(number);
    const report = { kind: "event", seq: 1, event: { type: "stage.reported", payload: { stage: "waiting", summary: "two fit", question: { text: "Which name?", options: ["max_items", "limit"] } } } } satisfies ParsedLine;
    const askedAt = await pg.db.transaction(async (tx) => {
      const [row] = await appendTurnLines(tx, { job: r.job, turn: r.turn }, [report]);
      await moveStage(tx, r.job, { stage: "waiting", at: row!.createdAt, eventId: reportMoveId(r.turn, 1) });
      return row!.createdAt;
    });
    await recordTurnFact(pg.db, await loadTurnProgress(pg.db, r.turn), { kind: "turn_ended", outcome: "done", lastSeq: 1, costUsd: null });
    return { ...r, question: agentQuestionId(r.turn, 1), askedAt };
  }

  const controls = async (job: string) =>
    (await readStream(pg.db, `job:${job}`)).filter((e) => e.type === "control.requested").map((e) => e.payload as { kind: string; reason: string; by: string; control_id: string; request_id: string });
  const answers = async (job: string) => (await readStream(pg.db, `job:${job}`)).filter((e) => e.type === "answer.recorded").map((e) => e.payload as { option: number | null; text: string; by: string });
  const stopEvent = (ref: SourceRef, why: "unlabeled" | "closed", by: { id: number; login: string } | null = alice) => ({ kind: "stop", ref, why, by: by && { source: "github" as const, ...by } }) as const;
  let commentIds = 50_000;
  const reply = (ref: SourceRef, body: string, at: Date, by = alice, commentId = commentIds++) =>
    githubIssues.parse({ kind: "comment", repo: ref.repo, number: ref.number, isPr: false, commentId, body, createdAt: at.toISOString(), author: { ...by, bot: false, association: "COLLABORATOR" } });

  test("a source request id is a UUID the event log accepts, derived from its parts", () => {
    expect(z.uuid().safeParse(uuidOf("stop", "github:acme/web#1", 1)).success).toBe(true);
    expect(uuidOf("answer", "acme/web#1", "9")).toBe(uuidOf("answer", "acme/web#1", "9"));
    expect(uuidOf("answer", "acme/web#1", "9")).not.toBe(uuidOf("answer", "acme/web#1", "10"));
  });

  test("removing the label stops the job once, as the person who removed it, with a stop control file", async () => {
    const r = await running(201);
    github.issues.find((i) => i.number === 201)!.labels = [];
    const tasks = recordingTasks();
    const event = stopEvent(r.ref, "unlabeled");
    expect(await admits(pg.db, event)).toBe(true);
    expect(await ingest(deps(tasks), event)).toMatchObject({ kind: "intent", job: r.job, state: { ok: true } });
    expect(await ingest(deps(tasks), event), "a duplicate delivery converges on the one stop").toMatchObject({ kind: "intent", state: { ok: true } });
    const stops = await controls(r.job);
    expect(stops).toEqual([expect.objectContaining({ kind: "stop", reason: "source", by: githubActor(alice.id, alice.login), request_id: uuidOf("stop", r.job, 1) })]);
    expect(controlKindOf(stops[0]!.control_id), "the driver reads its control file as a stop").toBe("stop");
  });

  test("closing the issue stops the job", async () => {
    const r = await running(202);
    github.issues.find((i) => i.number === 202)!.state = "closed";
    expect(await ingest(deps(), stopEvent(r.ref, "closed"))).toMatchObject({ kind: "intent", state: { ok: true } });
    expect(await controls(r.job)).toEqual([expect.objectContaining({ kind: "stop", reason: "source" })]);
  });

  test("a stop delivered after the label came back stops nothing", async () => {
    const r = await running(203);
    expect(await ingest(deps(), stopEvent(r.ref, "unlabeled"))).toEqual({ kind: "dropped", why: "still_filed" });
    expect(await controls(r.job)).toEqual([]);
  });

  test("a stop for a failed or merged job is not admitted", async () => {
    const failed = await running(204);
    await pg.db.transaction((tx) => moveStageNow(tx, failed.job, { stage: "failed", eventId: `turn_failed:${failed.turn}` }));
    expect(await admits(pg.db, stopEvent(failed.ref, "closed"))).toBe(false);
    const merged = await running(205);
    await pg.db.transaction((tx) => moveStageNow(tx, merged.job, { stage: "merged", eventId: `merged:${"a".repeat(40)}` }));
    expect(await admits(pg.db, stopEvent(merged.ref, "closed")), "Fixes #205 closes the issue when the PR merges").toBe(false);
    expect(await admits(pg.db, stopEvent({ source: "github", repo, number: 299 }, "closed")), "an issue with no job").toBe(false);
  });

  test("a reply from someone with repo write answers the open question with the option it names", async () => {
    const w = await waiting(210);
    github.setRole(repo, alice.login, "write");
    const event = reply(w.ref, "> Which name?\n2) it reads better", new Date(w.askedAt.getTime() + 60_000));
    expect(await admits(pg.db, event)).toBe(true);
    expect(await ingest(deps(), event)).toMatchObject({ kind: "intent", job: w.job, state: { ok: true } });
    expect(await answers(w.job)).toEqual([expect.objectContaining({ option: 1, text: "it reads better", by: githubActor(alice.id, alice.login) })]);
    expect(await ingest(deps(), event), "the same comment delivered twice answers once").toMatchObject({ kind: "intent", state: { ok: false, refusal: "already_answered" } });
    expect(await answers(w.job)).toHaveLength(1);
  });

  test("a reply from someone without repo write is dropped", async () => {
    const w = await waiting(211);
    const triager = { id: 303, login: "triager" };
    github.setRole(repo, triager.login, "triage");
    expect(await ingest(deps(), reply(w.ref, "1", new Date(w.askedAt.getTime() + 60_000), triager))).toEqual({ kind: "dropped", why: "not_permitted" });
    expect(await answers(w.job)).toEqual([]);
  });

  test("a reply written before the question was asked is dropped", async () => {
    const w = await waiting(212);
    github.setRole(repo, alice.login, "write");
    expect(await ingest(deps(), reply(w.ref, "1", new Date(w.askedAt.getTime() - 60_000)))).toEqual({ kind: "dropped", why: "stale_reply" });
    expect(await answers(w.job)).toEqual([]);
  });

  test("an answer from the dashboard wins over a later reply on the issue", async () => {
    const w = await waiting(213);
    github.setRole(repo, alice.login, "write");
    expect(await recordIntent(pg.db, { actor: actorOf("owner1"), role: "owner" }, w.job, { kind: "answer", questionId: w.question, option: 0, text: "", requestId: randomUUID() })).toMatchObject({ ok: true });
    expect(await ingest(deps(), reply(w.ref, "2", new Date(w.askedAt.getTime() + 60_000)))).toMatchObject({ kind: "intent", state: { ok: false, refusal: "already_answered" } });
    expect(await answers(w.job)).toEqual([expect.objectContaining({ option: 0, by: actorOf("owner1") })]);
  });

  test("a reply to a job with no open question is not admitted and not applied", async () => {
    const r = await running(214);
    const event = reply(r.ref, "1", new Date());
    expect(await admits(pg.db, event)).toBe(false);
    expect(await ingest(deps(), event)).toEqual({ kind: "dropped", why: "no_open_question" });
  });
});

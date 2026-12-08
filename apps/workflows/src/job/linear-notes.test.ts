import { actorOf, AttemptNumber, DEFAULT_SETTINGS, JOB_LIMITS, type JobId, linearActor, RepoFullName, reportMoveId, SandboxId, SnapshotId, type TurnId } from "@factory/core";
import {
  appendTurnLines,
  claimJob,
  createDatabase,
  type Database,
  loadTurnProgress,
  moveStage,
  readStream,
  recordIntent,
  recordTurnFact,
  saveSourceConnection,
  schema,
  sealingKeysFrom,
  seedRepo,
  sourceConfig,
  type TurnFact,
} from "@factory/db";
import { migrate } from "@factory/db/migrate";
import type { ParsedLine } from "@factory/events";
import { prReader } from "@factory/github";
import { linearCommentId } from "@factory/sources";
import { linearClient, linearLink } from "@factory/sources/link";
import { describeDb, FakeGitHub, FakeLinear, freshDatabase, NO_LIMIT, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { randomBytes, randomUUID } from "node:crypto";
import { linearConnection, NO_LINKS, sourceLinks } from "../sources/links";
import { pollSources } from "../sources/poll-sources";
import { advanceJob } from "./advance-job";
import { noJobCrash } from "./crash";
import type { JobDeps } from "./deps";

const repo = RepoFullName.parse("acme/web");
const keys = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: randomBytes(32).toString("base64") });
const OWNER = { actor: actorOf("owner"), role: "owner" } as const;
const sandboxId = SandboxId.parse("sbx-lnotes");

class Crashed extends Error {}

describeDb("notes on a job's Linear issue", () => {
  let database: TestDatabase;
  let pg: Database;
  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 8);
    await seedRepo(pg.db, repo);
    await connected("connected");
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  const github = new FakeGitHub();
  github.seedRepo(repo, { "README.md": "hi\n" });
  const linear = new FakeLinear();
  const alice = linear.addUser("Alice Member");
  linear.labelNamed("factory-failed");

  async function connected(state: "connecting" | "connected" | "failed", apiKey = linear.apiKey) {
    await saveSourceConnection(
      pg.db,
      keys,
      "linear",
      {
        config: { organizationId: linear.organization.id, organizationName: "Acme", urlKey: "acme", webhookId: null, defaultRepo: repo, oauthClientId: null },
        inbound: { webhookSecret: null, oauthClientSecret: null },
        outbound: { apiKey },
        state,
      },
      actorOf("owner1"),
    );
  }

  const deps = (): JobDeps => ({
    db: pg.db,
    runId: "trn-linear-notes",
    tasks: { start: async (_task, _args, key) => ({ runId: `trn-${key}` }), status: async () => "running", cancel: async () => "canceled" },
    maxRunning: NO_LIMIT,
    keptSandboxMs: JOB_LIMITS.keptSandboxMs,
    llmSettleMs: 0,
    sandboxes: { terminate: async () => {} },
    deliverControl: async () => {},
    stopCommand: async () => {},
    followTurn: async () => {},
    publicUrl: async () => "https://factory.test",
    prReader: async () => prReader({ appId: github.appId, privateKey: github.privateKey }, github.fetch),
    links: sourceLinks(pg.db, { github: async () => null, linear: () => linearConnection(pg.db, keys, { fetch: linear.fetch }) }),
    crash: noJobCrash,
    clock: () => new Date(),
    sleep: async () => {},
    log: () => {},
  });
  const run = (job: JobId, over: Partial<JobDeps> = {}) => advanceJob({ ...deps(), ...over }, { job });

  const started: TurnFact[] = [
    { kind: "sandbox_reserved", name: "fx-linear-notes", recipeHash: null },
    { kind: "sandbox_attached", name: "fx-linear-notes", sandboxId, snapshotId: SnapshotId.parse("snp-lnotes") },
    { kind: "workspace_prepared", path: "/workspace/notes", baseSha: "e".repeat(40), mode: "clone" },
    { kind: "turn_started", runId: "trn-turn", sandboxId, deadline: new Date(Date.now() + 3_600_000) },
  ];

  async function record(turn: TurnId, facts: TurnFact[]) {
    for (const fact of facts) expect(await recordTurnFact(pg.db, await loadTurnProgress(pg.db, turn), fact)).toBe("recorded");
  }

  async function filed() {
    const issue = linear.seedIssue({ labels: ["factory"] });
    const claimed = await claimJob(pg.db, { source: "linear", externalId: issue.id, task: "Fix the login bug", repo, claimedBy: linearActor(alice.id, alice.name), harness: "claude", model: null }, NO_LIMIT);
    await record(claimed.turn!, started);
    return { issue: issue.id, job: claimed.job, turn: claimed.turn! };
  }

  async function waiting() {
    const f = await filed();
    const report = { kind: "event", seq: 1, event: { type: "stage.reported", payload: { stage: "waiting", summary: "two fit", question: { text: "Which name, @alice?", options: ["max_items", "limit"] } } } } satisfies ParsedLine;
    await pg.db.transaction(async (tx) => {
      const [row] = await appendTurnLines(tx, { job: f.job, turn: f.turn }, [report]);
      await moveStage(tx, f.job, { stage: "waiting", at: row!.createdAt, eventId: reportMoveId(f.turn, 1) });
    });
    await record(f.turn, [{ kind: "turn_ended", outcome: "done", lastSeq: 1, costUsd: null }]);
    return f;
  }

  const notesOn = (issue: string) => linear.commentsOn(issue).map((c) => c.body);
  const finished = async (job: string) => (await readStream(pg.db, `job:${job}`)).filter((e) => e.type === "effect.finished").map((e) => (e.payload as { result: unknown }).result);
  const retried = async (job: string) => (await readStream(pg.db, `job:${job}`)).filter((e) => e.type === "effect.failed").map((e) => e.payload as { error: string; next_at: string | null });

  test("the claim note is commented once across two reactor runs, under the id its marker derives", async () => {
    const f = await filed();
    await run(f.job);
    await run(f.job);
    expect(notesOn(f.issue)).toEqual([expect.stringContaining(`is working on this issue. Follow the job at https://factory.test/jobs/${encodeURIComponent(f.job)}.`)]);
    expect(linear.commentsOn(f.issue)[0]!.id).toBe(linearCommentId(`note:${f.job}:claimed`));
    expect(linear.stateOf(f.issue).name).toBe("In Progress");
    expect(await finished(f.job)).toContainEqual({ kind: "commented", commentId: linearCommentId(`note:${f.job}:claimed`), action: "created" });
  });

  test("a question is commented once, numbered, inviting a comment reply, and its mention cannot notify", async () => {
    const w = await waiting();
    await run(w.job);
    await run(w.job);
    const [, question, ...rest] = notesOn(w.issue);
    expect(rest).toEqual([]);
    expect(question).toContain("1. max_items\n2. limit");
    expect(question).toContain("Answer with a comment on this issue");
    expect(question).toContain("@​alice");
  });

  test("a failed job gets one failure note pointing to the dashboard retry, and its issue goes back to Todo marked factory-failed", async () => {
    const f = await filed();
    await record(f.turn, [{ kind: "turn_ended", outcome: "failed_agent", lastSeq: 0, costUsd: null }]);
    await run(f.job);
    await run(f.job);
    expect(notesOn(f.issue)).toEqual([expect.stringContaining("is working on this issue"), expect.stringMatching(/could not finish this issue because a turn failed: the agent failed\.[\s\S]*The issue is in Todo with the `factory-failed` label\. The owner can retry the job from the dashboard/)]);
    expect(linear.stateOf(f.issue).name).toBe("Todo");
    expect(linear.labelNamesOf(f.issue).sort()).toEqual(["factory", "factory-failed"]);
  });

  test("a dashboard retry after a failure is neither stopped nor filed again by the poll", async () => {
    const f = await filed();
    await record(f.turn, [{ kind: "turn_ended", outcome: "failed_agent", lastSeq: 0, costUsd: null }]);
    await run(f.job);
    expect(await recordIntent(pg.db, OWNER, f.job, { kind: "retry_job", from: AttemptNumber.parse(1), note: null, requestId: randomUUID() })).toMatchObject({ ok: true });
    await run(f.job);
    const links = { linear: linearLink(linearClient(linear.apiKey, { fetch: linear.fetch }), pg.db, { defaultRepo: repo, organizationId: linear.organization.id }) };
    const summary = await pollSources({ db: pg.db, tasks: async () => deps().tasks, settings: { ...DEFAULT_SETTINGS, maxRunning: NO_LIMIT }, links, log: () => {} }, { at: new Date().toISOString() });
    expect(summary.outcomes).not.toHaveProperty("intent");
    expect(summary.outcomes).not.toHaveProperty("claimed");
    expect((await readStream(pg.db, `job:${f.job}`)).filter((e) => e.type === "control.requested")).toEqual([]);
    expect((await pg.db.select({ attempt: schema.jobs.attempt, stage: schema.jobs.stage }).from(schema.jobs).where(eq(schema.jobs.id, f.job)))[0]).toEqual({ attempt: 2, stage: "queued" });
  });

  test("a crash between the comment and effect.finished edits the comment on the replay instead of posting another", async () => {
    const f = await filed();
    const crash = (point: string) => (point === "after-source-note" ? Promise.reject(new Crashed(point)) : undefined);
    await expect(run(f.job, { crash })).rejects.toBeInstanceOf(Crashed);
    expect(notesOn(f.issue)).toHaveLength(1);
    await run(f.job);
    expect(notesOn(f.issue), "the replay edited its note").toHaveLength(1);
    expect(await finished(f.job)).toContainEqual({ kind: "commented", commentId: linearCommentId(`note:${f.job}:claimed`), action: "edited" });
  });

  test("with Linear not set up the note waits and is tried again later, instead of giving up", async () => {
    const f = await filed();
    await run(f.job, { links: NO_LINKS });
    expect(notesOn(f.issue)).toEqual([]);
    expect(await finished(f.job)).toEqual([]);
    expect(await retried(f.job)).toEqual([expect.objectContaining({ error: "linear is not connected to the factory", next_at: expect.any(String) })]);
  });

  test("a note goes out whatever the last check said, with no GitHub App, so long as a key and its workspace are stored", async () => {
    await connected("connecting");
    const f = await filed();
    await run(f.job, { prReader: async () => null });
    expect(notesOn(f.issue)).toEqual([expect.stringContaining("is working on this issue")]);
    await connected("connected");
  });

  test("a key Linear refuses retries the note and marks the connection failed with the reason", async () => {
    await connected("connected", "lin_api_revoked");
    const f = await filed();
    await run(f.job);
    expect(await finished(f.job)).toEqual([]);
    expect(await retried(f.job)).toEqual([expect.objectContaining({ next_at: expect.any(String) })]);
    expect(await sourceConfig(pg.db, "linear")).toMatchObject({ state: "failed", detail: expect.stringContaining("Linear refused the API key") });
    await connected("connected");
  });

  test("a deleted issue settles the note as refused", async () => {
    const f = await filed();
    linear.issue(f.issue).deleted = true;
    await run(f.job);
    expect(await finished(f.job)).toEqual([{ kind: "refused", reasons: ["Entity not found: Issue"] }]);
  });
});

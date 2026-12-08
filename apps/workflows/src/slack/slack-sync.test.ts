import { actorOf, type JobId, QuestionId, RepoFullName, SLACK_SYNC, type TurnId } from "@factory/core";
import {
  claimJob,
  claimSlackMessage,
  createDatabase,
  type Database,
  linkIdentity,
  ownerPrincipal,
  pressSlackMessage,
  recordIntent,
  saveSourceConnection,
  schema,
  sealingKeysFrom,
  seedRepo,
  slackDeliveryHealth,
  slackMessageRows,
  sourceConfig,
  updateSourceConfig,
} from "@factory/db";

import { migrate } from "@factory/db/migrate";
import { NO_LONGER_NEEDED, NOTICE_EVENT, slackRowId } from "@factory/sources";
import { describeDb, FakeSlack, freshDatabase, NO_LIMIT, started, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { type SlackSyncDeps, slackPlan, slackSync } from "./slack-sync";

const keys = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: "n".repeat(32) });
const REPO = RepoFullName.parse("acme/web");
const BASE = "https://factory.example";
const LEASE = SLACK_SYNC.leaseMs;

describeDb("slackSync", () => {
  let database: TestDatabase;
  let pg: Database;
  let slack: FakeSlack;
  let clock: Date;

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 4);
    await seedRepo(pg.db, REPO);
    await pg.db.insert(schema.users).values({ id: "owner1", name: "Octo Cat", email: "octocat@example.test", githubLogin: "octocat" });
    await pg.db.insert(schema.accounts).values({ id: "acc-owner", userId: "owner1", providerId: "github", accountId: "583231" });
    await pg.db.insert(schema.ownerBinding).values({ githubId: "583231", githubLogin: "octocat" });
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });
  beforeEach(async () => {
    slack = new FakeSlack();
    clock = new Date();
    await pg.db.delete(schema.slackMessages);
    await pg.db.update(schema.jobs).set({ stage: "implementing", question: null });
    await saveSourceConnection(
      pg.db,
      keys,
      "slack",
      {
        config: { teamId: slack.team.id, teamName: slack.team.name, botUserId: slack.botUserId, oauthClientId: null, notify: { kind: "owner_dm" }, notifyFrom: new Date(clock.getTime() - 3_600_000).toISOString() },
        inbound: { signingSecret: slack.signingSecret, oauthClientSecret: null },
        outbound: { botToken: slack.botToken },
        state: "connected",
      },
      actorOf("owner1"),
    );
    await linkIdentity(pg.db, "owner1", { provider: "slack", externalId: "U0OWNER", workspaceId: slack.team.id, displayName: "Octo Cat" });
  });

  const deps = (over: Partial<SlackSyncDeps> = {}): SlackSyncDeps => ({ db: pg.db, keys, baseUrl: BASE, clock: () => clock, runId: randomUUID(), fetch: slack.fetch, log: () => {}, ...over });
  const sync = (over: Partial<SlackSyncDeps> = {}) => slackSync(deps(over), { at: clock.toISOString() });
  const later = (ms: number) => (clock = new Date(clock.getTime() + ms));

  async function ask(text: string, options: string[] = ["Yes", "No"]): Promise<{ job: JobId; turn: TurnId }> {
    const claimed = started(await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: `Fix ${text}`, repo: REPO, claimedBy: "user:owner1" }, NO_LIMIT));
    await setQuestion(claimed.job, claimed.turn, text, options);
    return claimed;
  }
  const setQuestion = (job: JobId, turn: TurnId, text: string, options: string[], stageAt = clock) =>
    pg.db
      .update(schema.jobs)
      .set({ stage: "waiting", stageAt, question: { id: QuestionId.parse(`q:${turn}:1`), source: "agent", text, options, turn, asked_at: stageAt.toISOString() } })
      .where(eq(schema.jobs.id, job));
  const moveOn = (job: JobId) => pg.db.update(schema.jobs).set({ stage: "implementing", question: null }).where(eq(schema.jobs.id, job));
  const answer = async (job: JobId, turn: TurnId) => {
    expect(await recordIntent(pg.db, (await ownerPrincipal(pg.db))!, job, { kind: "answer", questionId: QuestionId.parse(`q:${turn}:1`), option: 0, text: "", requestId: randomUUID() })).toMatchObject({ ok: true });
    await moveOn(job);
  };
  const rows = () => slackMessageRows(pg.db, []);
  const allRows = () => pg.db.select().from(schema.slackMessages);
  const shownText = (post: { channel: string; ts: string }) => JSON.stringify(slack.shown(post.channel, post.ts)?.blocks);
  const toChannel = (id: string) => updateSourceConfig(pg.db, "slack", { notify: { kind: "channel", id }, notifyProblem: null });

  async function crashedPost(job: JobId, channel: string): Promise<string> {
    const notice = (await slackPlan(pg.db, clock)).notices.find((n) => n.item.card.id === job)!;
    const id = slackRowId(notice.key);
    expect((await claimSlackMessage(pg.db, { id, itemKey: notice.key, kind: notice.kind, job, channel, fingerprint: notice.fingerprint }, "dead-run", clock, LEASE)).kind).toBe("fresh");
    slack.postAsOther(channel, { event_type: NOTICE_EVENT, event_payload: { row: id } }, "lost");
    return id;
  }

  test("a question is posted once to the owner's DM, with the marker metadata, and a second run changes nothing", async () => {
    await ask("the login bug");
    expect(await sync()).toMatchObject({ kind: "synced", done: 1, failed: 0 });
    expect(slack.posts).toHaveLength(1);
    const [post] = slack.posts;
    expect(post).toMatchObject({ channel: "D0OWNER", metadata: { event_type: NOTICE_EVENT } });
    expect(post?.text).toContain("Fix the login bug");
    expect(JSON.stringify(post?.blocks)).toContain("1. Yes");
    expect(await rows()).toMatchObject([{ state: "open", ts: post?.ts, channel: "D0OWNER" }]);
    expect(await sync()).toMatchObject({ done: 0 });
    expect(slack.posts).toHaveLength(1);
    expect((await slackPlan(pg.db, clock)).ops).toEqual([]);
  });

  test("a changed question edits the message in place, and an answered one reads Answered", async () => {
    const { job, turn } = await ask("the cache");
    await sync();
    await setQuestion(job, turn, "Which cache layer?", ["Redis", "Memory"]);
    await sync();
    const [post] = slack.posts;
    expect(slack.posts).toHaveLength(1);
    expect(shownText(post!)).toContain("Which cache layer?");
    await answer(job, turn);
    await sync();
    expect(slack.posts).toHaveLength(1);
    expect(shownText(post!)).toContain("✅ Answered");
    expect(await rows()).toEqual([]);
    expect(await allRows()).toMatchObject([{ state: "resolved", resolution: "✅ Answered" }]);
  });

  test("a question that left the inbox without an answer does not claim it was answered", async () => {
    const { job } = await ask("the stop");
    await sync();
    await moveOn(job);
    await sync();
    expect(shownText(slack.posts[0]!)).toContain(NO_LONGER_NEEDED);
    expect(shownText(slack.posts[0]!)).not.toContain("Answered");
  });

  test("a run that crashed after chat.postMessage, before it stored the ts, is adopted by the next run: no second message", async () => {
    const { job } = await ask("the crash");
    await crashedPost(job, "D0OWNER");
    expect(await sync(), "inside the lease the dead run's row is left alone").toMatchObject({ done: 0 });
    later(LEASE + 1_000);
    expect(await sync()).toMatchObject({ done: 1 });
    expect(slack.posts).toHaveLength(1);
    expect(await rows()).toMatchObject([{ state: "open", ts: slack.posts[0]?.ts }]);
    expect(shownText(slack.posts[0]!), "the adopted message is brought up to date").toContain("Fix the crash");
  });

  test("two runs that died one after the other still leave one message: recovery searches from the first claim, not the last", async () => {
    const { job } = await ask("the double crash");
    const id = await crashedPost(job, "D0OWNER");
    later(LEASE + 1_000);
    const notice = (await slackPlan(pg.db, clock)).notices.find((n) => n.item.card.id === job)!;
    expect((await claimSlackMessage(pg.db, { id, itemKey: notice.key, kind: notice.kind, job, channel: "D0OWNER", fingerprint: notice.fingerprint }, "second-dead-run", clock, LEASE)).kind).toBe("reclaimed");
    later(LEASE + 1_000);
    expect(await sync()).toMatchObject({ done: 1 });
    expect(slack.posts, "the first run's message is adopted").toHaveLength(1);
  });

  test("two runs reclaiming one stale row at once post nothing new", async () => {
    const { job } = await ask("the stale race");
    await crashedPost(job, "D0OWNER");
    later(LEASE + 1_000);
    const results = await Promise.all([sync(), sync(), sync()]);
    expect(results.map((r) => (r.kind === "synced" ? r.done : -1)).sort()).toEqual([0, 0, 1]);
    expect(slack.posts).toHaveLength(1);
  });

  test("recovery reads past the first page of history", async () => {
    const { job } = await ask("the busy channel");
    await crashedPost(job, "D0OWNER");
    for (let i = 0; i < 250; i++) slack.postAsOther("D0OWNER");
    later(LEASE + 1_000);
    await sync();
    expect(slack.posts.filter((p) => p.metadata?.event_type === NOTICE_EVENT)).toHaveLength(1);
    expect((await rows())[0]?.ts).toBe(slack.posts[0]?.ts);
  });

  test("two syncs at once post one message", async () => {
    await ask("the race");
    await Promise.all([sync(), sync(), sync()]);
    expect(slack.posts).toHaveLength(1);
  });

  test("a run that lost its row to another run deletes the message it posted, so the item keeps one", async () => {
    await ask("the lost race");
    const racing: SlackSyncDeps["fetch"] = async (url, init) => {
      const response = await slack.fetch(url, init);
      if (String(url).endsWith("chat.postMessage")) await pg.db.update(schema.slackMessages).set({ claimedBy: "faster-run", state: "open", ts: "1700000000.000001" });
      return response;
    };
    expect(await sync({ fetch: racing })).toMatchObject({ done: 0, skipped: 1 });
    expect(slack.deleted).toHaveLength(1);
    expect(await rows()).toMatchObject([{ state: "open", ts: "1700000000.000001" }]);
  });

  test("a Slack outage fails the message, not the run; the next run after the lease posts it", async () => {
    await ask("the outage");
    slack.fail("chat.postMessage", "fatal_error");
    expect(await sync()).toMatchObject({ kind: "synced", done: 0, failed: 1 });
    expect(await rows()).toMatchObject([{ failures: 1 }]);
    slack.fail("chat.postMessage", null);
    later(LEASE + 1_000);
    expect(await sync()).toMatchObject({ done: 1, failed: 0 });
    expect(slack.posts).toHaveLength(1);
    expect(await rows()).toMatchObject([{ failures: 0, state: "open" }]);
  });

  test("a message that keeps failing stops being tried, and /setup/slack can show it as stuck with its error", async () => {
    const { job, turn } = await ask("the stuck edit");
    await sync();
    slack.fail("chat.update", "fatal_error");
    for (let i = 0; i < SLACK_SYNC.maxFailures; i++) {
      await setQuestion(job, turn, `Edit ${i}`, []);
      expect(await sync()).toMatchObject({ failed: 1 });
    }
    expect((await slackPlan(pg.db, clock)).ops, "nothing left that can progress, so reconcile starts nothing").toEqual([]);
    expect(await slackDeliveryHealth(pg.db)).toEqual({ stuck: 1, lastError: { error: "Slack chat.update failed: fatal_error", at: expect.any(Date) } });
  });

  test("a revoked token fails the connection with the reason, and nothing syncs until a new one is saved", async () => {
    await ask("the revoked token");
    slack.fail("conversations.open", "token_revoked");
    expect(await sync()).toMatchObject({ stopped: "token", failed: 0 });
    expect(await sourceConfig(pg.db, "slack")).toMatchObject({ state: "failed", detail: expect.stringContaining("revoked") });
    expect((await slackPlan(pg.db, clock)).ops).toEqual([]);
  });

  test("an edit after a press keeps the pending line and brings back no controls", async () => {
    const { job, turn } = await ask("the pressed question");
    await sync();
    const [row] = await rows();
    expect(await pressSlackMessage(pg.db, row!.id, "✅ Answered by @octocat", clock)).toBe(true);
    await setQuestion(job, turn, "A reworded question", ["Up", "Down"]);
    expect(await sync()).toMatchObject({ done: 1 });
    expect(shownText(slack.posts[0]!)).toContain("Answered by @octocat");
    expect(shownText(slack.posts[0]!)).not.toContain("inbox:");
  });

  test("a message someone deleted is posted again when it changes", async () => {
    const { job, turn } = await ask("the deleted message");
    await sync();
    slack.posts.length = 0;
    await setQuestion(job, turn, "Still there?", []);
    expect(await sync()).toMatchObject({ done: 1, failed: 0 });
    expect(slack.posts).toHaveLength(1);
    expect(await rows()).toMatchObject([{ state: "open", ts: slack.posts[0]?.ts }]);
  });

  test("a resolved item that comes back to the inbox reopens its message, or posts it again when it is gone", async () => {
    const { job, turn } = await ask("the comeback");
    await sync();
    const [post] = slack.posts;
    await moveOn(job);
    await sync();
    await setQuestion(job, turn, "the comeback", ["Yes", "No"]);
    expect(await sync()).toMatchObject({ done: 1 });
    expect(slack.posts).toHaveLength(1);
    expect(shownText(post!)).toContain("1. Yes");
    expect(shownText(post!)).not.toContain(NO_LONGER_NEEDED);
    expect(await rows()).toMatchObject([{ state: "open", ts: post?.ts }]);

    await moveOn(job);
    await sync();
    slack.posts.length = 0;
    await setQuestion(job, turn, "the comeback", ["Yes", "No"]);
    expect(await sync()).toMatchObject({ done: 1 });
    expect(slack.posts).toHaveLength(1);
    expect(await rows()).toMatchObject([{ state: "open", ts: slack.posts[0]?.ts }]);
  });

  test("an item already waiting when notifications started is not posted; a newer one is", async () => {
    const old = await ask("the backlog");
    await setQuestion(old.job, old.turn, "the backlog", [], new Date(clock.getTime() - 2 * 3_600_000));
    await ask("the fresh one");
    await sync();
    expect(slack.posts.map((p) => p.text)).toEqual([expect.stringContaining("Fix the fresh one")]);
  });

  test("a public channel the app never joined is joined before its history is read, so a crashed post is recovered", async () => {
    await toChannel("C0PUBLIC");
    const { job } = await ask("the public channel");
    await crashedPost(job, "C0PUBLIC");
    later(LEASE + 1_000);
    expect(await sync()).toMatchObject({ done: 1, failed: 0 });
    expect(slack.joined.has("C0PUBLIC")).toBe(true);
    expect(slack.posts).toHaveLength(1);
  });

  test("a private channel the app is not in stops notifications with a reason until the destination is saved again", async () => {
    slack.privateChannel("C0SECRET", false);
    await toChannel("C0SECRET");
    await ask("the private channel");
    expect(await sync()).toMatchObject({ stopped: "destination" });
    expect((await sourceConfig(pg.db, "slack"))?.config.notifyProblem).toContain("C0SECRET");
    expect(await sync()).toMatchObject({ kind: "blocked", why: expect.stringContaining("Invite the app") });
    expect((await slackPlan(pg.db, clock)).ops).toEqual([]);

    slack.privateChannel("C0SECRET", true);
    await toChannel("C0SECRET");
    later(LEASE + 1_000);
    expect(await sync(), "the refused claim is retried after its lease").toMatchObject({ done: 1 });
    expect(slack.posts.map((p) => p.channel)).toEqual(["C0SECRET"]);
  });

  test("the owner's DM needs the owner's Slack link in the connected workspace; until then nothing is planned or claimed", async () => {
    await pg.db.delete(schema.identityLinks);
    await linkIdentity(pg.db, "owner1", { provider: "slack", externalId: "U0ELSEWHERE", workspaceId: "T0OTHER", displayName: "Octo Cat" });
    await ask("the unlinked owner");
    expect(await sync()).toMatchObject({ kind: "blocked", why: expect.stringContaining("has not linked a Slack account") });
    expect((await slackPlan(pg.db, clock)).ops).toEqual([]);
    expect(await rows()).toEqual([]);
    expect(slack.calls).not.toContain("conversations.open");
  });

  test("an interrupted job stays off Slack, and nothing runs while Slack is not connected", async () => {
    const claimed = started(await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Idle", repo: REPO, claimedBy: "user:owner1" }, NO_LIMIT));
    await pg.db.update(schema.turns).set({ state: "done", outcome: "interrupted" }).where(eq(schema.turns.id, claimed.turn));
    const plan = await slackPlan(pg.db, clock);
    expect(plan.items.some((item) => item.card.id === claimed.job && item.kind === "idle"), "it is on the dashboard's inbox").toBe(true);
    expect(plan.notices.some((n) => n.item.card.id === claimed.job), "but not on Slack").toBe(false);
    await pg.db.update(schema.sourceConnections).set({ state: "failed" });
    expect(await sync()).toEqual({ kind: "not_connected" });
    expect((await slackPlan(pg.db, clock)).ops).toEqual([]);
  });
});

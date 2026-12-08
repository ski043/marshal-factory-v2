import { actorOf, type JobId, QuestionId, RepoFullName, type TurnId } from "@factory/core";
import { claimJob, claimSlackMessage, createDatabase, type Database, linkIdentity, saveSourceConnection, schema, sealingKeysFrom, seedRepo, slackMessageRows, updateSourceConfig } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { NOTICE_EVENT, slackRowId } from "@factory/sources";
import { describeDb, FakeSlack, freshDatabase, NO_LIMIT, started, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { type SlackSyncDeps, slackPlan, slackSync } from "./slack-sync";

const keys = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: "n".repeat(32) });
const REPO = RepoFullName.parse("acme/web");
const BASE = "https://factory.example";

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
        config: { teamId: slack.team.id, teamName: slack.team.name, botUserId: slack.botUserId, oauthClientId: null, notify: { kind: "owner_dm" } },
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

  async function ask(text: string, options: string[] = ["Yes", "No"]): Promise<{ job: JobId; turn: TurnId }> {
    const claimed = started(await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: `Fix ${text}`, repo: REPO, claimedBy: "user:owner1" }, NO_LIMIT));
    await setQuestion(claimed.job, claimed.turn, text, options);
    return claimed;
  }
  const setQuestion = (job: JobId, turn: TurnId, text: string, options: string[]) =>
    pg.db
      .update(schema.jobs)
      .set({ stage: "waiting", stageAt: clock, question: { id: QuestionId.parse(`q:${turn}:1`), source: "agent", text, options, turn, asked_at: clock.toISOString() } })
      .where(eq(schema.jobs.id, job));
  const answered = (job: JobId) => pg.db.update(schema.jobs).set({ stage: "implementing", question: null }).where(eq(schema.jobs.id, job));
  const rows = () => slackMessageRows(pg.db, []);
  const shownText = (post: { channel: string; ts: string }) => JSON.stringify(slack.shown(post.channel, post.ts)?.blocks);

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

  test("a changed question edits the message in place, and an answered one is resolved in place", async () => {
    const { job, turn } = await ask("the cache");
    await sync();
    await setQuestion(job, turn, "Which cache layer?", ["Redis", "Memory"]);
    await sync();
    const [post] = slack.posts;
    expect(slack.posts).toHaveLength(1);
    expect(shownText(post!)).toContain("Which cache layer?");
    await answered(job);
    await sync();
    expect(slack.posts).toHaveLength(1);
    expect(shownText(post!)).toContain("✅ Answered");
    expect(await rows()).toEqual([]);
    const [resolved] = await pg.db.select().from(schema.slackMessages);
    expect(resolved).toMatchObject({ state: "resolved", resolution: "✅ Answered" });
  });

  test("a run that crashed after chat.postMessage, before it stored the ts, is adopted by the next run: no second message", async () => {
    const { job } = await ask("the crash");
    const { notices } = await slackPlan(pg.db, clock);
    const notice = notices.find((n) => n.job === job)!;
    const id = slackRowId(notice.key);
    expect((await claimSlackMessage(pg.db, { id, itemKey: notice.key, kind: notice.kind, job, channel: "D0OWNER", fingerprint: notice.fingerprint }, "dead-run", clock, 120_000)).kind).toBe("fresh");
    await slack.fetch("https://slack.com/api/chat.postMessage", {
      method: "POST",
      headers: { authorization: `Bearer ${slack.botToken}` },
      body: new URLSearchParams({ channel: "D0OWNER", text: "lost", blocks: "[]", metadata: JSON.stringify({ event_type: NOTICE_EVENT, event_payload: { row: id } }) }).toString(),
    });
    expect(await sync(), "inside the lease the dead run's row is left alone").toMatchObject({ done: 0 });
    clock = new Date(clock.getTime() + 121_000);
    expect(await sync()).toMatchObject({ done: 1 });
    expect(slack.posts).toHaveLength(1);
    expect(await rows()).toMatchObject([{ state: "open", ts: slack.posts[0]?.ts }]);
    expect(shownText(slack.posts[0]!), "the adopted message is brought up to date").toContain("Fix the crash");
  });

  test("two syncs at once post one message", async () => {
    await ask("the race");
    await Promise.all([sync(), sync(), sync()]);
    expect(slack.posts).toHaveLength(1);
  });

  test("a Slack outage fails the message, not the run, and the next run after the lease posts it", async () => {
    await ask("the outage");
    slack.fail("chat.postMessage", "fatal_error");
    expect(await sync()).toMatchObject({ kind: "synced", done: 0, failed: 1 });
    slack.fail("chat.postMessage", null);
    clock = new Date(clock.getTime() + 121_000);
    expect(await sync()).toMatchObject({ done: 1, failed: 0 });
    expect(slack.posts).toHaveLength(1);
  });

  test("a channel destination posts there; the owner's DM needs a linked owner, and until then nothing is claimed", async () => {
    await updateSourceConfig(pg.db, "slack", { notify: { kind: "channel", id: "C0FACTORY" } });
    await ask("the channel");
    await sync();
    expect(slack.posts.map((p) => p.channel)).toEqual(["C0FACTORY"]);

    await pg.db.delete(schema.slackMessages);
    await updateSourceConfig(pg.db, "slack", { notify: { kind: "owner_dm" } });
    await pg.db.delete(schema.identityLinks);
    expect(await sync()).toMatchObject({ done: 0, skipped: 1 });
    expect(await rows()).toEqual([]);
  });

  test("an interrupted job stays off Slack, and nothing runs while Slack is not connected", async () => {
    const claimed = started(await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Idle", repo: REPO, claimedBy: "user:owner1" }, NO_LIMIT));
    await pg.db.update(schema.turns).set({ state: "done", outcome: "interrupted" }).where(eq(schema.turns.id, claimed.turn));
    const plan = await slackPlan(pg.db, clock);
    expect(plan.items.some((item) => item.card.id === claimed.job && item.kind === "idle"), "it is on the dashboard's inbox").toBe(true);
    expect(plan.notices.some((n) => n.job === claimed.job), "but not on Slack").toBe(false);
    await pg.db.update(schema.sourceConnections).set({ state: "failed" });
    expect(await sync()).toEqual({ kind: "not_connected" });
    expect((await slackPlan(pg.db, clock)).ops).toEqual([]);
  });
});

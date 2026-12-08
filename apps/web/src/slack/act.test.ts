import { actorOf, boardCard, inboxItemOf, type InboxAction, type JobId, QuestionId, RepoFullName, type TaskStarter } from "@factory/core";
import {
  claimJob,
  claimSlackMessage,
  createDatabase,
  type Database,
  inviteMember,
  joinMember,
  linkIdentity,
  loadBoardRow,
  openSlackMessage,
  removeMember,
  saveSourceConnection,
  schema,
  slackMessageById,
  sealingKeysFrom,
  seedRepo,
} from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { inboxActionId, pressRequestId, slackNoticeOf, slackRowId } from "@factory/sources";
import { describeDb, FakeSlack, freshDatabase, NO_LIMIT, started, type TestDatabase, triggerId } from "@factory/testing";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import type { SlackDeps } from "./context";
import { refusalText } from "./act";
import { handleSlack } from "./handler";

const REPO = RepoFullName.parse("acme/web");
const keys = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: "a".repeat(32) });
const OWNER = "U0OWNER";
const MONA = "U0MONA";

function recordingTasks(): TaskStarter & { keys: string[] } {
  const started: string[] = [];
  return { keys: started, start: async (_task, _args, key) => (started.push(key), { runId: `run-${started.length}` }), status: async () => "running", cancel: async () => "over" };
}

describeDb("acting on slack notifications", () => {
  let database: TestDatabase;
  let pg: Database;
  let slack: FakeSlack;

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 4);
    slack = new FakeSlack();
    await seedRepo(pg.db, REPO);
    await pg.db.insert(schema.users).values([
      { id: "owner1", name: "Octo Cat", email: "octocat@example.test", githubLogin: "octocat" },
      { id: "mona1", name: "Mona", email: "mona@example.test", githubLogin: "monalisa" },
    ]);
    await pg.db.insert(schema.accounts).values([
      { id: "acc-owner", userId: "owner1", providerId: "github", accountId: "583231" },
      { id: "acc-mona", userId: "mona1", providerId: "github", accountId: "583999" },
    ]);
    await pg.db.insert(schema.ownerBinding).values({ githubId: "583231", githubLogin: "octocat" });
    await inviteMember(pg.db, { login: "monalisa", by: actorOf("owner1"), requestId: randomUUID(), ownerLogin: "octocat", now: new Date() });
    await joinMember(pg.db, { login: "monalisa", githubId: "583999", githubLogin: "monalisa", atVersion: 1 });
    await linkIdentity(pg.db, "owner1", { provider: "slack", externalId: OWNER, workspaceId: slack.team.id, displayName: "Octo Cat" });
    await linkIdentity(pg.db, "mona1", { provider: "slack", externalId: MONA, workspaceId: slack.team.id, displayName: "Mona" });
    const config = { teamId: slack.team.id, teamName: slack.team.name, botUserId: slack.botUserId, oauthClientId: null, notify: { kind: "owner_dm" as const } };
    await saveSourceConnection(pg.db, keys, "slack", { config, inbound: { signingSecret: slack.signingSecret, oauthClientSecret: null }, outbound: { botToken: slack.botToken }, state: "connected" }, actorOf("owner1"));
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });
  beforeEach(() => {
    slack.responses.length = 0;
  });

  async function press(user: string, rowId: string, action: InboxAction, input: { option?: number; text?: string } = {}, trigger = triggerId()) {
    const tasks = recordingTasks();
    const deferred: Promise<void>[] = [];
    const deps: SlackDeps = { db: pg.db, tasks: async () => tasks, signingSecret: async () => slack.signingSecret, baseUrl: "https://factory.example", afterResponse: (work) => void deferred.push(work()), fetch: (url, init) => slack.fetch(url, init), log: () => {} };
    const typed = input.text !== undefined;
    const request = slack.blockAction(
      user,
      { action_id: inboxActionId(action, input.option), block_id: typed ? `${rowId}:${action}` : rowId, ...(typed ? { value: input.text } : {}) },
      {},
      { container: { type: "message", message_ts: "1.2", channel_id: "D0OWNER" }, trigger },
    );
    const response = await handleSlack(request, "interactions", deps);
    await Promise.all(deferred);
    return { status: response.status, tasks, reply: slack.responses.at(-1)?.body, requestId: pressRequestId(trigger) };
  }

  async function notified(job: JobId): Promise<{ rowId: string; key: string }> {
    const now = new Date();
    const item = inboxItemOf(boardCard((await loadBoardRow(pg.db, job))!, now), now)!;
    const notice = slackNoticeOf(item)!;
    const id = slackRowId(item.key);
    await claimSlackMessage(pg.db, { id, itemKey: item.key, kind: notice.kind, job, channel: "D0OWNER", fingerprint: notice.fingerprint }, "sync", now, 120_000);
    await openSlackMessage(pg.db, id, "sync", "1700000000.000100", notice.fingerprint, now);
    return { rowId: id, key: item.key };
  }

  const claim = async (task: string) => started(await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task, repo: REPO, claimedBy: "user:owner1" }, NO_LIMIT));
  const setJob = (job: JobId, values: Partial<typeof schema.jobs.$inferInsert>) => pg.db.update(schema.jobs).set(values).where(eq(schema.jobs.id, job));
  const recorded = async (requestId: string) =>
    (await pg.db.select({ by: sql<string>`${schema.events.payload}->>'by'`, type: schema.events.type }).from(schema.events).where(sql`${schema.events.payload}->>'request_id' = ${requestId}`)).map((e) => `${e.type} by ${e.by}`);

  async function question() {
    const { job, turn } = await claim("Ask me");
    await setJob(job, { stage: "waiting", stageAt: new Date(), question: { id: QuestionId.parse(`q:${turn}:1`), source: "agent", text: "Which one?", options: ["Left", "Right"], turn, asked_at: new Date().toISOString() } });
    return { job, ...(await notified(job)) };
  }

  test("an option button answers as the linked person, once for a double press, and shows who answered at once", async () => {
    const { rowId } = await question();
    const first = await press(MONA, rowId, "answer", { option: 1 });
    const second = await press(MONA, rowId, "answer", { option: 1 });
    expect([...(await recorded(first.requestId)), ...(await recorded(second.requestId))]).toEqual(["answer.recorded by user:mona1"]);
    expect(first.reply).toMatchObject({ replace_original: true });
    expect(JSON.stringify(first.reply)).toContain("Answered by @monalisa");
    expect(JSON.stringify(first.reply), "the pending message has no buttons left").not.toContain("inbox:");
    expect(first.tasks.keys.filter((k) => k.startsWith("slackSync:"))).toHaveLength(1);
  });

  test("a typed answer in the message's input answers with that text", async () => {
    const { rowId } = await question();
    const { requestId } = await press(OWNER, rowId, "answer", { text: "Go left, it is closer" });
    const [event] = await pg.db.select({ payload: schema.events.payload }).from(schema.events).where(sql`${schema.events.payload}->>'request_id' = ${requestId}`);
    expect(event?.payload).toMatchObject({ option: null, text: "Go left, it is closer", by: actorOf("owner1") });
  });

  test("approve and merge, and request changes, on a review", async () => {
    const approve = await claim("Review me");
    await setJob(approve.job, { stage: "pr", prState: "open", prNumber: 4, prUrl: "https://github.com/acme/web/pull/4", checks: { kind: "read", value: { kind: "success", names: ["test"] } }, decision: { headSha: "a".repeat(40), outcome: "would_merge", blockers: [], reasons: [] } });
    const a = await notified(approve.job);
    const approved = await press(OWNER, a.rowId, "approve_merge");
    expect(await recorded(approved.requestId)).toEqual(["merge.approved by user:owner1"]);

    const change = await claim("Change me");
    await setJob(change.job, { stage: "pr", prState: "open", prNumber: 5, prUrl: "https://github.com/acme/web/pull/5", checks: { kind: "read", value: { kind: "success", names: ["test"] } }, decision: { headSha: "c".repeat(40), outcome: "handover", blockers: ["needs a human"], reasons: [] } });
    const c = await notified(change.job);
    const changed = await press(MONA, c.rowId, "request_changes", { text: "Rename the flag" });
    expect(await recorded(changed.requestId), JSON.stringify(changed.reply)).toEqual([expect.stringMatching(/ by user:mona1$/)]);
  });

  test("retry and dismiss on a failed job, and retry revert on a failed revert", async () => {
    const failed = await claim("Fail me");
    await setJob(failed.job, { stage: "failed", stageAt: new Date(), stageEventId: `turn_failed:${failed.turn}` });
    await pg.db.update(schema.turns).set({ state: "failed", outcome: "failed_agent" }).where(eq(schema.turns.id, failed.turn));
    const f = await notified(failed.job);
    const retried = await press(OWNER, f.rowId, "retry_job");
    expect(await recorded(retried.requestId), JSON.stringify(retried.reply)).toEqual(["attempt.retry_requested by user:owner1"]);

    const other = await claim("Dismiss me");
    await setJob(other.job, { stage: "failed", stageAt: new Date(), stageEventId: `turn_failed:${other.turn}` });
    await pg.db.update(schema.turns).set({ state: "failed", outcome: "failed_agent" }).where(eq(schema.turns.id, other.turn));
    const d = await notified(other.job);
    const dismissed = await press(MONA, d.rowId, "dismiss");
    expect(await recorded(dismissed.requestId), JSON.stringify(dismissed.reply)).toEqual(["attention.dismissed by user:mona1"]);

    const merged = await claim("Revert me");
    await setJob(merged.job, { stage: "merged", stageAt: new Date() });
    await pg.db.insert(schema.merges).values({ job: merged.job, attempt: 1, number: 9, sha: "d".repeat(40), via: "factory", at: new Date(), watchState: "revert_failed", watchDetail: "conflict" });
    const r = await notified(merged.job);
    const reverted = await press(OWNER, r.rowId, "retry_revert");
    expect(await recorded(reverted.requestId), JSON.stringify(reverted.reply)).toEqual(["revert.retry_requested by user:owner1"]);
  });

  test("a press on a message whose item moved on records nothing and says so", async () => {
    const { rowId, job } = await question();
    await setJob(job, { stage: "implementing", question: null });
    const stale = await press(OWNER, rowId, "answer", { option: 0 });
    expect(await recorded(stale.requestId)).toEqual([]);
    expect(stale.reply).toMatchObject({ response_type: "ephemeral", text: expect.stringContaining("moved on") });
  });

  test("an unlinked user gets the link prompt and records nothing; a removed member's link stops acting", async () => {
    const { rowId } = await question();
    const stranger = await press("U0STRANGER", rowId, "answer", { option: 0 });
    expect(JSON.stringify(stranger.reply)).toContain("Link your account");
    await removeMember(pg.db, { login: "monalisa", by: actorOf("owner1"), requestId: randomUUID(), now: new Date() });
    const removed = await press(MONA, rowId, "answer", { option: 0 });
    expect(JSON.stringify(removed.reply)).toContain("Link your account");
    expect([...(await recorded(stranger.requestId)), ...(await recorded(removed.requestId))]).toEqual([]);
  });

  test("each press is its own request: a second change request records again, and so does Approve shown again", async () => {
    const { job } = await claim("Press twice");
    await setJob(job, { stage: "pr", prState: "open", prNumber: 6, prUrl: "https://github.com/acme/web/pull/6", checks: { kind: "read", value: { kind: "success", names: ["test"] } }, decision: { headSha: "e".repeat(40), outcome: "would_merge", blockers: [], reasons: [] } });
    const { rowId } = await notified(job);
    const first = await press(OWNER, rowId, "request_changes", { text: "Rename the flag" });
    const second = await press(OWNER, rowId, "request_changes", { text: "And the test" });
    expect([...(await recorded(first.requestId)), ...(await recorded(second.requestId))]).toHaveLength(2);
    const approve = await press(OWNER, rowId, "approve_merge");
    await setJob(job, { merging: null });
    const again = await press(OWNER, rowId, "approve_merge");
    expect([...(await recorded(approve.requestId)), ...(await recorded(again.requestId))]).toEqual(["merge.approved by user:owner1", "merge.approved by user:owner1"]);
  });

  test("a press records the pending line on the row, and a press on a message that resolved meanwhile leaves the message alone", async () => {
    const { rowId } = await question();
    await press(OWNER, rowId, "answer", { option: 0 });
    expect(await slackMessageById(pg.db, rowId)).toMatchObject({ pending: "✅ Answered by @octocat" });

    const other = await question();
    await pg.db.update(schema.slackMessages).set({ state: "resolved" }).where(eq(schema.slackMessages.id, other.rowId));
    const late = await press(OWNER, other.rowId, "answer", { option: 0 });
    expect(late.reply).toMatchObject({ response_type: "ephemeral", text: expect.stringContaining("already settled") });
  });

  test("a merge refused because the PR changed says so", () => {
    expect(refusalText({ action: "approve_merge", option: null, text: null }, { refusal: "not_allowed", merge: "head_moved" })).toContain("pull request changed");
  });
});

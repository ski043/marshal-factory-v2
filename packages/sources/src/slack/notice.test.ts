import { type BoardCard, type InboxItem, ItemKey, JobId, QuestionId, RepoFullName } from "@factory/core";
import { describe, expect, test } from "bun:test";
import { blockProblem } from "@factory/testing";
import { NO_LONGER_NEEDED, renderNotice, resolutionOf, slackNoticeOf, slackRowId } from "./notice";

const KEY = ItemKey.parse("question:dashboard:a#1:q1");
const card = (over: Partial<BoardCard> = {}): BoardCard =>
  ({
    id: JobId.parse("dashboard:a"),
    key: "d-abc",
    title: "Fix <the> login & signup",
    repo: RepoFullName.parse("acme/web"),
    stage: "waiting",
    stageAt: new Date("2026-12-08T12:00:00Z"),
    stageCause: null,
    stageEventId: null,
    attempt: 1,
    harness: "claude",
    costUsd: null,
    pr: null,
    dismissedItem: null,
    driver: null,
    live: null,
    attention: { kind: "question", id: QuestionId.parse("q:turn_x:1"), text: "Which <token> & key? ghp_abcdefghijklmnopqrstuvwxyz0123", options: ["Keep", "Rotate"] },
    ci: null,
    evidence: null,
    ...over,
  }) as BoardCard;
const item = (c: BoardCard = card()): InboxItem => ({ key: KEY, kind: "question", since: c.stageAt, card: c });
const facts = { baseUrl: "https://factory.example" };

describe("renderNotice", () => {
  test("escapes mrkdwn, redacts token-shaped text, numbers the options and links the job", () => {
    const text = JSON.stringify(renderNotice(item(), facts));
    expect(text, "the header is plain text").toContain('"text":"❓ Fix <the> login & signup"');
    expect(text, "the mrkdwn reason is escaped").toContain("Which &lt;token&gt; &amp; key?");
    expect(text).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123");
    expect(text).toContain("[redacted]");
    expect(text).toContain("1. Keep\\n2. Rotate");
    expect(text).toContain("https://factory.example/jobs/dashboard%3Aa");
    expect(renderNotice(item(), facts).blocks.at(-1)).toMatchObject({ type: "actions", block_id: slackRowId(KEY) });
  });

  test("an open question offers its options and a free-text input, all tied to the row; a status removes every control", () => {
    const message = renderNotice(item(), facts);
    const text = JSON.stringify(message);
    expect(text).toContain('"action_id":"inbox:answer:0"');
    expect(text).toContain('"action_id":"inbox:answer:1"');
    expect(message.blocks).toContainEqual(expect.objectContaining({ type: "input", block_id: `${slackRowId(KEY)}:answer`, dispatch_action: true }));
    expect(JSON.stringify(renderNotice(item(), facts, { kind: "pending", text: "Answered" }))).not.toContain("inbox:");
  });

  test.each([
    ["review", { stage: "pr", attention: { kind: "would_merge", headSha: "a".repeat(40) } }, ["inbox:approve_merge", "inbox:request_changes", "inbox:dismiss"]],
    ["failed", { stage: "failed", attention: null }, ["inbox:retry_job", "inbox:dismiss"]],
    ["revert_failed", { stage: "merged", attention: { kind: "revert_failed", reason: "conflict", retried: false } }, ["inbox:retry_revert", "inbox:dismiss"]],
  ] as const)("a %s message offers the dashboard inbox's actions for it", (kind, over, ids) => {
    const text = JSON.stringify(renderNotice({ ...item(card(over as Partial<BoardCard>)), kind }, facts));
    for (const id of ids) expect(text).toContain(`"action_id":"${id}"`);
  });

  test("a status replaces the reason", () => {
    const text = JSON.stringify(renderNotice(item(), facts, { kind: "resolved", text: "✅ Answered" }));
    expect(text).toContain('"text":"*✅ Answered*"');
    expect(text).not.toContain("Which &lt;token&gt;");
  });

  test("the title and the reason are cleaned like any displayed text: tokens, controls and bidi marks", () => {
    const dirty = card({ title: "Fix\u001b[31m it \u202Exoxb-1234-5678-abcdefghijkl", attention: { kind: "question", id: QuestionId.parse("q:turn_x:1"), text: "Paste xoxb-1234-5678-abcdefghijkl here", options: [] } });
    const text = JSON.stringify(renderNotice(item(dirty), facts));
    expect(text).not.toContain("xoxb-");
    expect(text).not.toContain("\\u001b");
    expect(text).toContain("⟦U+202E⟧");
  });

  test("a worst-case reason of & and < stays inside Slack's limits once escaped, and the fallback text is escaped too", () => {
    const worst = card({ title: "<!channel> & <@U1>", attention: { kind: "question", id: QuestionId.parse("q:turn_x:1"), text: "&<".repeat(1_500), options: [] } });
    const message = renderNotice(item(worst), facts);
    expect(blockProblem(message.text, message.blocks)).toBeNull();
    const section = message.blocks[1] as { text: { text: string } };
    expect(section.text.text.length).toBeLessThanOrEqual(3_000);
    expect(section.text.text).toMatch(/(&amp;|&lt;)…$/);
    expect(message.text).not.toContain("<!channel>");
    expect(message.text).toContain("&lt;!channel&gt;");
  });

  test("a pull request that failed to open reads as that, with the dashboard's hint, not as a question", () => {
    const failed = card({ attention: { kind: "pr_failed", reason: "push_rejected", turn: "turn_x" as never } });
    const text = JSON.stringify(renderNotice(item(failed), facts));
    expect(text).toContain("*Pull request failed:*");
    expect(text).not.toContain("*Question:*");
  });
});

describe("slackNoticeOf", () => {
  test("the fingerprint follows what the message says", () => {
    const first = slackNoticeOf(item());
    const changed = slackNoticeOf(item(card({ attention: { kind: "question", id: QuestionId.parse("q:turn_x:1"), text: "Another question", options: [] } })));
    expect(first?.fingerprint).toBe(slackNoticeOf(item())?.fingerprint);
    expect(changed?.fingerprint).not.toBe(first?.fingerprint);
  });

  test("idle and held items are not sent", () => {
    expect(slackNoticeOf({ ...item(), kind: "idle" })).toBeNull();
    expect(slackNoticeOf({ ...item(), kind: "held_idle" })).toBeNull();
  });
});

describe("resolutionOf", () => {
  const FAILED_KEY = ItemKey.parse("failed:dashboard:a#1:turn_failed:turn_x");
  test.each([
    ["an answered question", "question", KEY, card({ stage: "implementing", attention: null }), true, "✅ Answered"],
    ["a question whose job failed", "question", KEY, card({ stage: "failed", attention: null, stageCause: "turn_failed" }), false, "❌ Failed"],
    ["a question whose job was stopped", "question", KEY, card({ stage: "failed", attention: null, stageCause: "stop" }), false, NO_LONGER_NEEDED],
    ["a question nobody answered, after a takeover", "question", KEY, card({ stage: "implementing", attention: null }), false, NO_LONGER_NEEDED],
    ["a dismissed question", "question", KEY, card({ dismissedItem: KEY }), false, "Dismissed"],
    ["a merged review", "review", KEY, card({ stage: "merged", attention: null }), false, "✅ Merged"],
    ["an approved review", "review", KEY, card({ stage: "pr", attention: { kind: "merging" } }), false, "✅ Approved, merging"],
    ["a review sent back with changes", "review", KEY, card({ stage: "implementing", attention: null, stageCause: "changes" }), false, "↩️ Changes requested"],
    ["a review whose PR just moved on", "review", KEY, card({ stage: "pr", attention: null }), false, NO_LONGER_NEEDED],
    ["a failed job retried", "failed", FAILED_KEY, card({ stage: "queued", attention: null, attempt: 2 }), false, "🔁 Retried"],
    ["a failed job that left the inbox in the same attempt", "failed", FAILED_KEY, card({ stage: "failed", attention: null, stageCause: "stop" }), false, NO_LONGER_NEEDED],
    ["a failed revert being retried", "revert_failed", KEY, card({ stage: "merged", attention: { kind: "reverting" } }), false, "🔁 Retrying the revert"],
  ] as const)("%s reads as %#", (_, kind, key, now, answered, expected) => {
    expect(resolutionOf(kind, key, { card: now, questionAnswered: answered })).toBe(expected);
  });

  test("a job that is gone no longer needs anyone", () => {
    expect(resolutionOf("question", KEY, { card: null, questionAnswered: false })).toBe(NO_LONGER_NEEDED);
  });
});

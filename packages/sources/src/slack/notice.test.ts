import { type BoardCard, type InboxItem, ItemKey, JobId, QuestionId, RepoFullName } from "@factory/core";
import { describe, expect, test } from "bun:test";
import { redact, renderNotice, resolutionOf, slackNoticeOf, slackRowId } from "./notice";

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
const facts = { baseUrl: "https://factory.example", secrets: ["s3cr3t-value"] };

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

  test("a status replaces the reason", () => {
    const text = JSON.stringify(renderNotice(item(), facts, { kind: "resolved", text: "✅ Answered" }));
    expect(text).toContain("*✅ Answered* · Question");
    expect(text).not.toContain("Which &lt;token&gt;");
  });

  test("redact drops a given secret and known token shapes", () => {
    expect(redact("a s3cr3t-value b xoxb-1234567890-abc", ["s3cr3t-value"])).toBe("a [redacted] b [redacted]");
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
  test.each([
    ["question", card({ stage: "implementing", attention: null }), "✅ Answered"],
    ["question", card({ stage: "failed", attention: null }), "❌ Failed"],
    ["question", card({ dismissedItem: KEY }), "Dismissed"],
    ["review", card({ stage: "merged", attention: null }), "✅ Merged"],
    ["review", card({ stage: "pr", attention: { kind: "merging" } }), "✅ Approved, merging"],
    ["review", card({ stage: "implementing", attention: null }), "↩️ Changes requested"],
    ["failed", card({ stage: "queued", attention: null }), "🔁 Retried"],
    ["revert_failed", card({ stage: "merged", attention: { kind: "reverting" } }), "🔁 Retrying the revert"],
  ] as const)("%s, with the job now at %#, reads as the resolution", (kind, now, expected) => {
    expect(resolutionOf(kind, KEY, now)).toBe(expected);
  });

  test("a job that is gone resolves plainly", () => {
    expect(resolutionOf("question", KEY, null)).toBe("Resolved");
  });
});

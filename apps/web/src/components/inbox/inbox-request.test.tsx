import { type Actor, ActorId, type BoardCard, DRIVER_IDLE_MS, inboxItemOf, JobId, NO_JOB_SPEND, QuestionId, RepoFullName, TurnId } from "@factory/core";
import { describe, expect, test } from "bun:test";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ActorNamesProvider } from "@/components/activity/actor-names";
import { BoardCard as Card } from "@/components/board/board-card";
import { ComputeRateProvider } from "@/components/compute-rate";
import { MeProvider } from "@/components/me";
import { InboxRequest } from "./inbox-request";

const ME = ActorId.parse("user:me");
const OTHER = ActorId.parse("user:other");
const NOW = new Date("2026-11-30T12:00:00Z");
const since = new Date(NOW.getTime() - DRIVER_IDLE_MS - 3_600_000);

const card = (over: Partial<BoardCard> = {}): BoardCard => ({
  id: JobId.parse("dashboard:00000000-0000-4000-8000-000000000001"),
  key: "d-job1",
  title: "Rename MAX_ITEMS",
  harness: "claude",
  model: null,
  repo: RepoFullName.parse("acme/web"),
  stage: "pr",
  stageAt: since,
  claimedAt: since,
  claimTx: "1",
  lastActivityAt: since,
  stageCause: null,
  stageEventId: null,
  dismissedItem: null,
  prDispatched: false,
  driver: null,
  attempt: 1,
  spend: NO_JOB_SPEND,
  pr: null,
  live: null,
  attention: null,
  ci: null,
  evidence: null,
  acts: { stage: "pr", attempt: 1, stopRequested: false, prState: "open", decision: null, merging: null, watch: null, retryOpen: false, dismissible: null, turns: 1, live: false, pushing: false, question: false, driver: null, commandOpen: false, commandsUnpushed: 0, sandbox: "none" },
  ...over,
});
const heldBy = (by: ActorId) =>
  card({ driver: { by, since, activeAt: since }, attention: { kind: "taken_over", by, since, activeAt: since }, acts: { ...card().acts, driver: by } });

const wrap = (node: ReactNode, me: Actor = { actor: ME, role: "owner" }) =>
  renderToStaticMarkup(
    <ComputeRateProvider usdPerHour={0.158}>
      <MeProvider me={me}>
        <ActorNamesProvider names={{ [OTHER]: "hubot" }}>{node}</ActorNamesProvider>
      </MeProvider>
    </ComputeRateProvider>,
  );
const text = (html: string) => html.replace(/<[^>]+>/g, "").replace(/&#x27;|&rsquo;/g, "'");
const row = (c: BoardCard, at: Date = NOW) => wrap(<InboxRequest item={inboxItemOf(c, at)!} now={at.getTime()} at={at} />);

describe("the held_idle inbox card", () => {
  test("says whose hold went idle and offers Hand back and Dismiss", () => {
    const html = row(heldBy(ME));
    expect(text(html)).toMatch(/Taken over by you, idle since .*\. The factory starts nothing on its own until the job is handed back\./);
    expect(html).toContain("Hand back");
    expect(html).toContain("Dismiss");
    expect(text(row(heldBy(OTHER)))).toContain("Taken over by hubot, idle since");
  });

  test("Dismiss asks for the item the card was computed with, though the card's own acts were computed before the hold went idle", () => {
    const held = heldBy(ME);
    expect(held.acts.dismissible, "the server read the card before the idle time passed").toBeNull();
    const item = inboxItemOf(held, NOW)!;
    expect(row(held)).toContain(`name="item" value="${item.key}"`);
  });
});

describe("the failed inbox card after Retry job", () => {
  test("names the same wait as the job page: GitHub once the attempt dispatched a PR, the next attempt otherwise", () => {
    const retrying = (over: Partial<BoardCard>) =>
      card({ stage: "failed", stageAt: NOW, stageEventId: "evt-stop", attention: { kind: "failed", outcome: "cancelled", setup: null }, acts: { ...card().acts, stage: "failed", prState: null, retryOpen: true }, ...over });
    expect(text(row(retrying({ prDispatched: false })))).toContain("Starting attempt 2");
    expect(text(row(retrying({ prDispatched: true })))).toContain("Waiting on GitHub");
  });
});

describe("a question with long answers", () => {
  test("each option is a full-width button that can grow past one line", () => {
    const option = "Recipe-only PR that keeps 'lint: bun run format:check' and reverts the formatted files. CI stays red until main is formatted separately.";
    const asking = card({
      stage: "waiting",
      attention: { kind: "question", id: QuestionId.parse("q:t-1:1"), text: "How should I proceed?", options: [option] },
      acts: { ...card().acts, stage: "waiting", question: true },
    });
    const html = row(asking);
    expect(text(html)).toContain(option);
    expect(html).toContain("sm:h-auto");
    expect(html).toContain("whitespace-normal");
    expect(html).toContain("w-full");
  });
});

describe("the idle inbox card", () => {
  test("offers Stop beside the message box", () => {
    const interrupted = card({ stage: "implementing", attention: { kind: "interrupted", turn: TurnId.parse("turn_a") }, acts: { ...card().acts, stage: "implementing" } });
    const html = row(interrupted);
    expect(html).toContain("Send a message");
    expect(html).toContain("Stop job");
  });
});

describe("the board card's hold chip", () => {
  test("reads Taken over by you for my hold and names another driver", () => {
    expect(text(wrap(<Card card={heldBy(ME)} now={Date.now()} movedAt={undefined} />))).toContain("Taken over by you");
    expect(text(wrap(<Card card={heldBy(OTHER)} now={Date.now()} movedAt={undefined} />))).toContain("Taken over by hubot");
  });
});

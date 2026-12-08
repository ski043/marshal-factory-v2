import { type Actor, ActorId, type BoardCard, DRIVER_IDLE_MS, inboxItemOf, JobId, NO_JOB_SPEND, RepoFullName, TurnId } from "@factory/core";
import { describe, expect, test } from "bun:test";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ActorNamesProvider } from "@/components/activity/actor-names";
import { BoardCard as Card } from "@/components/board/board-card";
import { MeProvider } from "@/components/me";
import { InboxRow } from "./inbox-row";

const ME = ActorId.parse("user:me");
const OTHER = ActorId.parse("user:other");
const NOW = new Date("2026-11-30T12:00:00Z");
const since = new Date(NOW.getTime() - DRIVER_IDLE_MS - 3_600_000);

const card = (over: Partial<BoardCard> = {}): BoardCard => ({
  id: JobId.parse("dashboard:00000000-0000-4000-8000-000000000001"),
  key: "d-job1",
  title: "Rename MAX_ITEMS",
  harness: "claude",
  repo: RepoFullName.parse("acme/web"),
  stage: "pr",
  stageAt: since,
  stageCause: null,
  stageEventId: null,
  dismissedItem: null,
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
    <MeProvider me={me}>
      <ActorNamesProvider names={{ [OTHER]: "hubot" }}>{node}</ActorNamesProvider>
    </MeProvider>,
  );
const text = (html: string) => html.replace(/<[^>]+>/g, "").replace(/&#x27;|&rsquo;/g, "'");
const row = (c: BoardCard, at: Date = NOW) => wrap(<InboxRow item={inboxItemOf(c, at)!} now={at.getTime()} at={at} />);

describe("the held_idle inbox row", () => {
  test("says whose hold went idle and offers Hand back and Dismiss", () => {
    const html = row(heldBy(ME));
    expect(text(html)).toMatch(/Taken over by you, idle since .*\. The factory starts nothing on its own until the job is handed back\./);
    expect(html).toContain("Hand back");
    expect(html).toContain("Dismiss");
    expect(text(row(heldBy(OTHER)))).toContain("Taken over by hubot, idle since");
  });

  test("Dismiss asks for the item the row was computed with, though the card's own acts were computed before the hold went idle", () => {
    const held = heldBy(ME);
    expect(held.acts.dismissible, "the server read the card before the idle time passed").toBeNull();
    const item = inboxItemOf(held, NOW)!;
    expect(row(held)).toContain(`name="item" value="${item.key}"`);
  });
});

describe("the idle inbox row", () => {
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

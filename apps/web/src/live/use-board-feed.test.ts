import { ActorId, type BoardCard, DRIVER_IDLE_MS, inboxOf, JobId, NO_JOB_SPEND, QuestionId, RepoFullName } from "@factory/core";
import { expect, test } from "bun:test";
import { badgeOf, type BoardState, foldBoard } from "./use-board-feed";

const NOW = new Date("2026-11-26T10:10:00Z");

const card = (n: number, over: Partial<BoardCard> = {}): BoardCard => ({
  id: JobId.parse(`dashboard:00000000-0000-4000-8000-00000000000${n}`),
  key: `d-job${n}`,
  title: `Job ${n}`,
  harness: "claude",
  repo: RepoFullName.parse("acme/web"),
  stage: "queued",
  stageAt: new Date(`2026-11-26T10:0${n}:00Z`),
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
  acts: { stage: "queued", attempt: 1, stopRequested: false, prState: null, decision: null, merging: null, watch: null, retryOpen: false, dismissible: null, turns: 1, live: false, pushing: false, question: false, driver: null, commandOpen: false, commandsUnpushed: 0, sandbox: "none" },
  ...over,
});
const wire = (c: BoardCard) => JSON.parse(JSON.stringify(c)) as BoardCard;
const empty: BoardState = { cards: [], movedAt: new Map() };

test("frames keep one card per job, newest stage move first, and mark only stage changes as moves", () => {
  const [a, b] = [card(1), card(2)];
  let state = foldBoard(empty, { type: "snapshot", cards: [wire(a), wire(b)] }, 1);
  expect(state.cards.map((c) => c.id)).toEqual([b.id, a.id]);
  expect(state.cards[0]!.stageAt).toBeInstanceOf(Date);

  state = foldBoard(state, { type: "upsert", cards: [wire({ ...a, spend: { ...NO_JOB_SPEND, awake: [{ from: 0, to: 60_000 }] } })] }, 2);
  expect(state.movedAt.size, "a spend tick is not a move").toBe(0);

  const moved = { ...a, stage: "triage" as const, stageAt: new Date("2026-11-26T10:05:00Z") };
  state = foldBoard(state, { type: "upsert", cards: [wire(moved)] }, 3);
  expect(state.cards.map((c) => [c.id, c.stage])).toEqual([[a.id, "triage"], [b.id, "queued"]]);
  expect(state.movedAt.get(a.id)).toBe(3);

  state = foldBoard(state, { type: "snapshot", cards: [wire(moved), wire(b)] }, 4);
  expect(state.cards, "a reconnect's snapshot replaces, never duplicates").toHaveLength(2);

  state = foldBoard(state, { type: "remove", ids: [b.id] }, 5);
  expect(state.cards.map((c) => c.id)).toEqual([a.id]);
});

test("the badge count equals inboxOf over the same feed and drops when a card leaves", () => {
  const failed = card(1, { stage: "failed", stageCause: "stop", stageEventId: "stop:job-1" });
  const asking = card(2, { stage: "waiting", attention: { kind: "question", id: QuestionId.parse("q:t-1:1"), text: "Which name?", options: [] } });
  const quiet = card(3);
  let state = foldBoard(empty, { type: "snapshot", cards: [failed, asking, quiet].map(wire) }, 1);
  expect(badgeOf(state, NOW)).toBe(inboxOf(state.cards, NOW).length);
  expect(inboxOf(state.cards, NOW).map((item) => item.kind)).toEqual(["question", "failed"]);
  expect(badgeOf(state, NOW)).toBe(2);

  const key = inboxOf(state.cards, NOW).find((item) => item.kind === "failed")!.key;
  state = foldBoard(state, { type: "upsert", cards: [wire({ ...failed, dismissedItem: key })] }, 2);
  expect(badgeOf(state, NOW), "a dismissed item leaves the badge").toBe(1);

  state = foldBoard(state, { type: "remove", ids: [asking.id] }, 3);
  expect(badgeOf(state, NOW), "a card that leaves the board takes its item with it").toBe(0);
});

test("a hold crossing DRIVER_IDLE_MS raises the badge at the same now the list shows its held_idle item, with no new frame", () => {
  const by = ActorId.parse("user:me");
  const since = new Date("2026-11-30T08:00:00Z");
  const held = card(1, { stage: "pr", driver: { by, since, activeAt: since }, attention: { kind: "taken_over", by, since, activeAt: since } });
  const state = foldBoard(empty, { type: "snapshot", cards: [wire(held)] }, 1);
  const before = new Date(since.getTime() + DRIVER_IDLE_MS - 1_000);
  const after = new Date(since.getTime() + DRIVER_IDLE_MS);
  expect([badgeOf(state, before), inboxOf(state.cards, before).length]).toEqual([0, 0]);
  expect(inboxOf(state.cards, after).map((item) => item.kind)).toEqual(["held_idle"]);
  expect(badgeOf(state, after)).toBe(1);
});

import { type BoardCard, inboxOf, JobId, QuestionId, RepoFullName } from "@factory/core";
import { expect, test } from "bun:test";
import { badgeOf, type BoardState, foldBoard } from "./use-board-feed";

const card = (n: number, over: Partial<BoardCard> = {}): BoardCard => ({
  id: JobId.parse(`dashboard:00000000-0000-4000-8000-00000000000${n}`),
  key: `d-job${n}`,
  title: `Job ${n}`,
  repo: RepoFullName.parse("acme/web"),
  stage: "queued",
  stageAt: new Date(`2026-11-26T10:0${n}:00Z`),
  stageCause: null,
  stageEventId: null,
  dismissedItem: null,
  driver: null,
  attempt: 1,
  costUsd: null,
  pr: null,
  live: null,
  attention: null,
  ci: null,
  acts: { stage: "queued", attempt: 1, stopRequested: false, prState: null, decision: null, merging: null, watch: null, retryOpen: false, dismissible: null, turns: 1, live: false, question: false, driver: null, commandOpen: false, commandsSinceTurn: 0, commandsUnpushed: 0 },
  ...over,
});
const wire = (c: BoardCard) => JSON.parse(JSON.stringify(c)) as BoardCard;
const empty: BoardState = { cards: [], movedAt: new Map() };

test("frames keep one card per job, newest stage move first, and mark only stage changes as moves", () => {
  const [a, b] = [card(1), card(2)];
  let state = foldBoard(empty, { type: "snapshot", cards: [wire(a), wire(b)] }, 1);
  expect(state.cards.map((c) => c.id)).toEqual([b.id, a.id]);
  expect(state.cards[0]!.stageAt).toBeInstanceOf(Date);

  state = foldBoard(state, { type: "upsert", cards: [wire({ ...a, costUsd: 0.2 })] }, 2);
  expect(state.movedAt.size, "a cost tick is not a move").toBe(0);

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
  expect(badgeOf(state, new Date())).toBe(inboxOf(state.cards, new Date()).length);
  expect(inboxOf(state.cards, new Date()).map((item) => item.kind)).toEqual(["question", "failed"]);
  expect(badgeOf(state, new Date())).toBe(2);

  const key = inboxOf(state.cards, new Date()).find((item) => item.kind === "failed")!.key;
  state = foldBoard(state, { type: "upsert", cards: [wire({ ...failed, dismissedItem: key })] }, 2);
  expect(badgeOf(state, new Date()), "a dismissed item leaves the badge").toBe(1);

  state = foldBoard(state, { type: "remove", ids: [asking.id] }, 3);
  expect(badgeOf(state, new Date()), "a card that leaves the board takes its item with it").toBe(0);
});

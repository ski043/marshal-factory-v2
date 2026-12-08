import { describe, expect, test } from "bun:test";
import { ActorId } from "./actors";
import { NO_COMMANDS } from "./commands";
import { DRIVER_IDLE_MS } from "./takeover";
import { type Attention, boardCard, type BoardCard, type BoardRow, jobActions } from "./board";
import { EXTERNAL_ID_MAX, JobId, RepoFullName, TurnId } from "./ids";
import { INBOX_ACTIONS, INBOX_FAILED_MAX_AGE_MS, INBOX_RANK, inboxItemOf, inboxOf, type InboxKind, ItemKey, itemKeyParts } from "./inbox";
import { agentQuestionId } from "./questions";
import { MAX_ATTEMPTS } from "./retry";
import { factoryEventId, FACTORY_CAUSES, reportMoveId } from "./stages";

const JOB = JobId.parse("dashboard:00000000-0000-4000-8000-000000000007");
const TURN = TurnId.parse("t-0000000000000007");
const HEAD = "a".repeat(40);
const OWNER = { actor: ActorId.parse("user:owner"), role: "owner" } as const;
const NOW = new Date("2026-11-26T10:00:00Z");
const since = new Date("2026-11-26T09:59:00Z");

const row = (over: Partial<BoardRow> = {}): BoardRow => ({
  id: JOB,
  key: "d-inbox007",
  title: "Rename the limit",
  harness: "claude",
  repo: RepoFullName.parse("acme/web"),
  stage: "implementing",
  stageAt: new Date("2026-11-26T10:00:00Z"),
  stageCause: null,
  stageEventId: null,
  attempt: 1,
  costUsd: 0.12,
  pr: null,
  turn: null,
  prFailure: null,
  question: null,
  stopRequested: false,
  prState: null,
  observed: null,
  decision: null,
  merging: null,
  watch: null,
  retry: null,
  dismissedItem: null,
  driver: null,
  turns: 1,
  commands: NO_COMMANDS,
  sandboxLive: true,
  prPushing: false,
  setupFailure: null,
  evidence: null,
  prHead: null,
  ...over,
});

const itemAt = (card: BoardCard, now = NOW) => inboxItemOf(card, now);

const withAttention = (attention: Attention, over: Partial<BoardCard> = {}): BoardCard => ({ ...boardCard(row(), NOW), attention, ...over });

describe("the inbox", () => {
  test("one row per Attention kind", () => {
    const question = { kind: "question", id: agentQuestionId(TURN, 2), text: "Which name?", options: ["max_items", "limit"] } as const;
    const ROWS: { readonly [K in Attention["kind"]]: { attention: Extract<Attention, { kind: K }>; item: InboxKind | null } } = {
      stopping: { attention: { kind: "stopping" }, item: null },
      failed: { attention: { kind: "failed", outcome: "failed_agent", setup: null }, item: null },
      question: { attention: question, item: "question" },
      pr_failed: { attention: { kind: "pr_failed", reason: "not_installed", turn: TURN }, item: "question" },
      slot: { attention: { kind: "slot" }, item: null },
      interrupted: { attention: { kind: "interrupted", turn: TURN }, item: "idle" },
      closed: { attention: { kind: "closed" }, item: null },
      merging: { attention: { kind: "merging" }, item: null },
      would_merge: { attention: { kind: "would_merge", headSha: HEAD }, item: "review" },
      handover: { attention: { kind: "handover", reason: "No CI ran on this repo.", headSha: HEAD }, item: "review" },
      watching: { attention: { kind: "watching", until: since }, item: null },
      reverting: { attention: { kind: "reverting" }, item: null },
      reverted: { attention: { kind: "reverted", number: 14 }, item: null },
      revert_failed: { attention: { kind: "revert_failed", reason: "FORBIDDEN", retried: false }, item: "revert_failed" },
      red_preexisting: { attention: { kind: "red_preexisting" }, item: null },
      taken_over: { attention: { kind: "taken_over", by: ActorId.parse("user:alice"), since: NOW, activeAt: NOW }, item: null },
    };
    for (const [kind, { attention, item }] of Object.entries(ROWS)) {
      expect(itemAt(withAttention(attention))?.kind ?? null, kind).toBe(item);
    }
  });

  test("a job stopped after a done turn is a failed item", () => {
    const stopped = boardCard(row({ stage: "failed", stageCause: "stop", stageEventId: `stop:${JOB}#1`, turn: { id: TURN, kind: "start", state: "done", outcome: "done", since } }), NOW);
    expect(stopped.attention, "attentionOf has nothing to say about it").toBeNull();
    const item = itemAt(stopped);
    expect(item?.kind).toBe("failed");
    expect(item?.key).toBe(ItemKey.parse(`failed:${JOB}#1:stop:${JOB}#1`));
    expect(jobActions(stopped.acts, OWNER).retryJob).toBe(true);
    expect(jobActions(stopped.acts, OWNER).dismiss).toBe(item!.key);
  });

  test("an item key's attempt and instance read back, though the job id holds colons", () => {
    expect(itemKeyParts(ItemKey.parse("question:slack:C0/1700000000.000100/1.2.ab#3:q:turn_abc:1"))).toEqual({ attempt: 3, instance: "q:turn_abc:1" });
    expect(itemKeyParts(ItemKey.parse("nonsense"))).toBeNull();
  });

  test("a question item's key holds the question id and its only action is answer", () => {
    const id = agentQuestionId(TURN, 2);
    const card = boardCard(row({ stage: "waiting", question: { id, text: "Which name?", options: ["max_items", "limit"] }, turn: { id: TURN, kind: "start", state: "done", outcome: "done", since } }), NOW);
    const item = itemAt(card)!;
    expect(item.kind).toBe("question");
    expect(item.key).toBe(ItemKey.parse(`question:${JOB}#1:${id}`));
    expect(INBOX_ACTIONS.question).toEqual(["answer"]);
    expect(jobActions(card.acts, OWNER).dismiss, "a question is never dismissible").toEqual({ no: "not_offered" });
  });

  test("a dismissed key hides the item and a new head gives a new key", () => {
    const review = (headSha: string, dismissedItem: ItemKey | null = null) =>
      boardCard(row({
        stage: "pr",
        pr: { number: 7, url: "https://github.com/acme/web/pull/7" },
        prState: "open",
        observed: { state: "open", checks: { kind: "read", value: { kind: "success", names: ["test"] } }, headOwned: true, mergeable: "mergeable" },
        decision: { headSha, outcome: "would_merge", blockers: [], reasons: [] },
        dismissedItem,
      }), NOW);
    const first = itemAt(review(HEAD))!;
    expect(first.key).toBe(ItemKey.parse(`review:${JOB}#1:${HEAD}`));
    expect(itemAt(review(HEAD, first.key)), "the dismissed item is hidden").toBeNull();
    expect(jobActions(review(HEAD, first.key).acts, OWNER).dismiss, "and offers no second dismiss").toEqual({ no: "not_offered" });
    const moved = itemAt(review("b".repeat(40), first.key));
    expect(moved?.key, "a new head is a new item").toBe(ItemKey.parse(`review:${JOB}#1:${"b".repeat(40)}`));
  });

  test("a revert that fails again after Retry revert is a new item, even after the first was dismissed", () => {
    const watch = { at: since, state: "revert_failed" as const, detail: "FORBIDDEN", revertNumber: null, retried: false };
    const first = itemAt(boardCard(row({ stage: "merged", watch }), NOW))!;
    expect(itemAt(boardCard(row({ stage: "merged", watch, dismissedItem: first.key }), NOW)), "dismissed").toBeNull();
    const again = itemAt(boardCard(row({ stage: "merged", watch: { ...watch, retried: true }, dismissedItem: first.key }), NOW));
    expect(again?.kind).toBe("revert_failed");
    expect(again?.key).not.toBe(first.key);
  });

  test("an idle and a pr_failed item key on the turn, a revert_failed item on the merge id, so a new instance after a dismiss is a new item", () => {
    const LATER = TurnId.parse("t-0000000000000008");
    const ended = (id: TurnId, outcome: "interrupted" | "done") => ({ id, kind: "steer" as const, state: "done" as const, outcome, since });
    const idle = (id: TurnId, dismissedItem: ItemKey | null = null) => itemAt(boardCard(row({ turn: ended(id, "interrupted"), dismissedItem }), NOW));
    const prFailed = (id: TurnId, dismissedItem: ItemKey | null = null) => itemAt(boardCard(row({ stage: "waiting", prFailure: "not_installed", turn: ended(id, "done"), dismissedItem }), NOW));
    const watch = { at: since, state: "revert_failed" as const, detail: "FORBIDDEN", revertNumber: null, retried: false };
    const revert = (attempt: number) => itemAt(boardCard(row({ stage: "merged", attempt, watch }), NOW));

    expect([idle(TURN)?.key, prFailed(TURN)?.key, revert(1)?.key, revert(2)?.key]).toEqual([
      ItemKey.parse(`idle:${JOB}#1:${TURN}`),
      ItemKey.parse(`question:${JOB}#1:${TURN}`),
      ItemKey.parse(`revert_failed:${JOB}#1:${JOB}#1`),
      ItemKey.parse(`revert_failed:${JOB}#2:${JOB}#2`),
    ]);
    expect(idle(TURN, idle(TURN)!.key), "a dismissed interruption is hidden").toBeNull();
    expect(idle(LATER, idle(TURN)!.key)?.key, "a new interruption comes back").toBe(ItemKey.parse(`idle:${JOB}#1:${LATER}`));
    expect(prFailed(LATER, prFailed(TURN)!.key)?.key, "a new PR failure comes back").toBe(ItemKey.parse(`question:${JOB}#1:${LATER}`));
  });

  test("every kind keys within ItemKey at the longest job id, turn id and event id", () => {
    const id = JobId.parse(`dashboard:${"x".repeat(EXTERNAL_ID_MAX)}`);
    const turn = TurnId.parse(`t${"y".repeat(199)}`);
    const longestCause = [...FACTORY_CAUSES].sort((a, b) => b.length - a.length)[0]!;
    const ended = { id: turn, kind: "steer" as const, state: "done" as const, outcome: "interrupted" as const, since };
    const at = (over: Partial<BoardRow>) => () => itemAt(boardCard(row({ id, attempt: MAX_ATTEMPTS, ...over }), NOW))?.kind;
    const cases = {
      "failed by a factory move": at({ stage: "failed", stageEventId: factoryEventId(longestCause, `${id}#${MAX_ATTEMPTS}`) }),
      "failed by a report": at({ stage: "failed", stageEventId: reportMoveId(turn, Number.MAX_SAFE_INTEGER) }),
      question: at({ stage: "waiting", question: { id: agentQuestionId(turn, Number.MAX_SAFE_INTEGER), text: "?", options: [] } }),
      pr_failed: at({ stage: "waiting", prFailure: "not_installed", turn: { ...ended, outcome: "done" } }),
      idle: at({ turn: ended }),
      revert_failed: at({ stage: "merged", watch: { at: since, state: "revert_failed", detail: "x", revertNumber: null, retried: true } }),
    };
    for (const [label, item] of Object.entries(cases)) expect(item, label).not.toThrow();
  });

  test("inboxOf sorts by rank and then by age", () => {
    const at = (iso: string) => new Date(iso);
    const card = (id: string, attention: Attention, stageAt: Date) => withAttention(attention, { id: JobId.parse(`dashboard:00000000-0000-4000-8000-00000000000${id}`), stageAt });
    const cards = [
      withAttention({ kind: "slot" }),
      { ...boardCard(row({ id: JobId.parse("dashboard:00000000-0000-4000-8000-000000000001"), stage: "failed", stageEventId: "stop:x", stageAt: at("2026-11-26T08:00:00Z") }), NOW) },
      card("2", { kind: "would_merge", headSha: HEAD }, at("2026-11-26T09:00:00Z")),
      card("3", { kind: "interrupted", turn: TURN }, at("2026-11-26T08:30:00Z")),
      card("4", { kind: "question", id: agentQuestionId(TURN, 1), text: "?", options: [] }, at("2026-11-26T09:30:00Z")),
      card("5", { kind: "revert_failed", reason: "FORBIDDEN", retried: false }, at("2026-11-26T09:10:00Z")),
    ];
    expect(inboxOf(cards, NOW).map((item) => [item.kind, item.card.id.slice(-1)])).toEqual([
      ["revert_failed", "5"],
      ["question", "4"],
      ["idle", "3"],
      ["review", "2"],
      ["failed", "1"],
    ]);
  });

  test("a held job is no item while its driver acts, and held_idle once the driver has not acted for DRIVER_IDLE_MS", () => {
    const ALICE = ActorId.parse("user:alice");
    const takeOver = new Date("2026-11-26T06:00:00Z");
    const activeAt = new Date("2026-11-26T07:00:00Z");
    const card = boardCard(row({ driver: { by: ALICE, since: takeOver, activeAt } }), NOW);
    expect(card.attention).toEqual({ kind: "taken_over", by: ALICE, since: takeOver, activeAt });
    expect(itemAt(card, new Date(activeAt.getTime() + DRIVER_IDLE_MS - 1)), "the driver acted within the window").toBeNull();
    const idle = itemAt(card, new Date(activeAt.getTime() + DRIVER_IDLE_MS))!;
    expect(idle.kind).toBe("held_idle");
    expect(idle.key, "the instance is the driver's since").toBe(ItemKey.parse(`held_idle:${JOB}#1:${takeOver.toISOString()}`));
    expect(INBOX_ACTIONS.held_idle).toEqual(["hand_back", "dismiss"]);
    expect(INBOX_RANK.held_idle).toBe(1);
    expect(INBOX_ACTIONS.idle).toEqual(["steer", "stop", "dismiss"]);
    const late = new Date(activeAt.getTime() + DRIVER_IDLE_MS);
    expect(jobActions(boardCard(row({ driver: { by: ALICE, since: takeOver, activeAt } }), late).acts, OWNER).dismiss, "a held_idle item can be dismissed").toBe(idle.key);
    expect(inboxOf([card], late).map((item) => item.kind)).toEqual(["held_idle"]);
    expect(inboxOf([card], NOW), "the badge does not count a held job that is not idle").toEqual([]);
  });
  test("a failed item leaves the inbox and the badge once its failing move is older than INBOX_FAILED_MAX_AGE_MS, and Retry stays on the card", () => {
    const DAY = 24 * 3_600_000;
    expect(INBOX_FAILED_MAX_AGE_MS).toBe(7 * DAY);
    const failedAt = (age: number) => boardCard(row({ stage: "failed", stageEventId: `stop:${JOB}#1`, stageAt: new Date(NOW.getTime() - age) }), NOW);
    expect(itemAt(failedAt(6 * DAY))?.kind, "six days old").toBe("failed");
    expect(itemAt(failedAt(INBOX_FAILED_MAX_AGE_MS))?.kind, "exactly the age").toBe("failed");
    expect(itemAt(failedAt(INBOX_FAILED_MAX_AGE_MS + 1)), "a millisecond past the age").toBeNull();
    expect(itemAt(failedAt(8 * DAY)), "eight days old").toBeNull();
    expect(inboxOf([failedAt(8 * DAY), failedAt(6 * DAY)], NOW).map((item) => item.card.stageAt.getTime()), "the badge counts the six-day-old one only").toEqual([NOW.getTime() - 6 * DAY]);
    const old = failedAt(8 * DAY);
    expect(jobActions(old.acts, OWNER).retryJob, "the job page still offers Retry").toBe(true);
    expect(jobActions(old.acts, OWNER).dismiss, "and nothing to dismiss").toEqual({ no: "not_offered" });
  });

  test("questions, reviews, failed reverts, idle and held_idle items never age out", () => {
    const stageAt = new Date(NOW.getTime() - 8 * 24 * 3_600_000);
    const ended = { id: TURN, kind: "steer" as const, state: "done" as const, since: stageAt };
    const cards: Record<Exclude<InboxKind, "failed">, BoardCard> = {
      question: boardCard(row({ stage: "waiting", stageAt, question: { id: agentQuestionId(TURN, 1), text: "Which name?", options: [] }, turn: { ...ended, outcome: "done" } }), NOW),
      review: boardCard(row({ stage: "pr", stageAt, pr: { number: 7, url: "https://github.com/acme/web/pull/7" }, prState: "open", observed: { state: "open", checks: { kind: "read", value: { kind: "success", names: ["test"] } }, headOwned: true, mergeable: "mergeable" }, decision: { headSha: HEAD, outcome: "would_merge", blockers: [], reasons: [] } }), NOW),
      revert_failed: boardCard(row({ stage: "merged", stageAt, watch: { at: stageAt, state: "revert_failed", detail: "FORBIDDEN", revertNumber: null, retried: false } }), NOW),
      idle: boardCard(row({ stageAt, turn: { ...ended, outcome: "interrupted" } }), NOW),
      held_idle: boardCard(row({ stageAt, driver: { by: ActorId.parse("user:alice"), since: stageAt, activeAt: stageAt } }), NOW),
    };
    for (const [kind, card] of Object.entries(cards)) expect(itemAt(card)?.kind, kind).toBe(kind as InboxKind);
  });
});

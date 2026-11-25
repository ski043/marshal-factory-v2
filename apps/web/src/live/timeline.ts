import { type Cause, isAfter, JOB_START, type JobCursor, OUTCOMES, parseCursor, type Stage, type TurnId, type TurnOutcome, type TurnState } from "@factory/core";
import type { FeedEvent } from "@factory/db";
import { clip, type PrRequest, type StageReport } from "@factory/events";
import { outcomeText, PR_FAILURE_TEXT } from "./format";

export type TurnMark = { phase: "requested"; prompt: string } | { phase: "started" } | { phase: "resumed"; generation: number } | { phase: "ended"; outcome: TurnOutcome; text: string; costUsd: number | null };

export type Diff = { path: string; added: number; removed: number };

export type TimelineItem = { key: string; at: string } & (
  | { kind: "queued"; title: string; repo: string }
  | { kind: "stage"; from: Stage; to: Stage; cause: Cause }
  | { kind: "stage_refused"; from: Stage; to: Stage; reason: string }
  | { kind: "turn"; turn: TurnId; n: number; mark: TurnMark }
  | { kind: "message"; turn: TurnId; messageId: string; role: "assistant" | "thought"; text: string; clipped: boolean }
  | { kind: "tool"; turn: TurnId; callId: string; title: string; toolKind: string; status: "running" | "completed" | "failed"; input: string; output: string | null; diffs: Diff[] }
  | { kind: "plan"; turn: TurnId; entries: { content: string; status: string }[] }
  | { kind: "report"; turn: TurnId; report: StageReport }
  | { kind: "pr"; turn: TurnId; request: PrRequest | null }
  | { kind: "pr_opened"; turn: TurnId; number: number; url: string }
  | { kind: "notice"; turn: TurnId | null; level: "info" | "warn" | "error"; text: string }
);

export interface TurnSummary {
  id: TurnId;
  n: number;
  state: TurnState;
  outcome: TurnOutcome | null;
  costUsd: number | null;
}

export interface JobView {
  title: string | null;
  repo: string | null;
  prompt: string | null;
  stage: Stage;
  turns: TurnSummary[];
  pr: { number: number; url: string } | null;
  /** The loaded window of the timeline, in cursor order. Rows before `items[0]` load on demand while `older` is true. */
  items: TimelineItem[];
  older: boolean;
  cursor: string;
  events: number;
  /** Each updatable row's key, by slot. A slot whose row is outside the window still names it, so a late update is not mistaken for a new row. */
  slots: Record<string, string>;
  /** Updates that reached a row outside the window, replayed when that row loads. */
  deferred: FeedEvent[];
}

export const EMPTY_VIEW: JobView = { title: null, repo: null, prompt: null, stage: "queued", turns: [], pr: null, items: [], older: false, cursor: "0-0", events: 0, slots: {}, deferred: [] };

/** Rows the job page renders on load; older ones load on demand. */
export const TIMELINE_WINDOW = 200;
/** A message stops growing here, so one runaway message cannot fill the page. */
export const MESSAGE_TEXT_MAX = 64_000;

/** `keep` trims the view to its newest rows; `before` folds only rows created before that key, for loading older rows. */
export interface FoldWindow {
  keep?: number;
  before?: string;
}

export interface OlderRows {
  before: string;
  /** The cursor the server folded through, which the client had already folded. */
  through: string;
  items: TimelineItem[];
  older: boolean;
}

const cursorOf = (wire: string): JobCursor => parseCursor(wire) ?? JOB_START;

export const latestTurn = (view: JobView): TurnSummary | null => view.turns.at(-1) ?? null;

export function jobCost(view: JobView): number | null {
  const known = view.turns.map((t) => t.costUsd).filter((c): c is number => c !== null);
  return known.length === 0 ? null : Math.round(known.reduce((a, b) => a + b, 0) * 1e6) / 1e6;
}

export function foldFeed(view: JobView, events: readonly FeedEvent[], window: FoldWindow = {}): JobView {
  let last = cursorOf(view.cursor);
  const fresh = events.filter((event) => {
    const at = cursorOf(event.cursor);
    if (!isAfter(at, last)) return false;
    last = at;
    return true;
  });
  if (fresh.length === 0) return view;
  const next: JobView = { ...view, turns: view.turns.map((t) => ({ ...t })), items: [...view.items], slots: { ...view.slots }, deferred: [...view.deferred] };
  const before = window.before === undefined ? undefined : cursorOf(window.before);
  for (const event of fresh) {
    if (apply(next, event, before) === "outside") next.deferred.push(event);
  }
  if (window.keep !== undefined && next.items.length > window.keep) {
    next.items = next.items.slice(-window.keep);
    next.older = true;
  }
  next.cursor = fresh.at(-1)!.cursor;
  next.events += fresh.length;
  return next;
}

/** Puts older rows in front of the window, then replays the updates they missed after the server folded them. */
export function withOlder(view: JobView, page: OlderRows): JobView {
  if (view.items[0]?.key !== page.before) return view;
  const through = cursorOf(page.through);
  const rows: JobView = { ...EMPTY_VIEW, items: [...page.items], slots: view.slots };
  const deferred = view.deferred.filter((event) => isAfter(cursorOf(event.cursor), through) && apply(rows, event, undefined) === "outside");
  return { ...view, items: [...rows.items, ...view.items], older: page.older, deferred };
}

type Applied = "applied" | "outside";

/** Folds one event into the window; "outside" when it updates a row that is not loaded. */
function apply(view: JobView, feed: FeedEvent, before: JobCursor | undefined): Applied {
  let applied: Applied = "applied";
  const add: Add = (item, slot) => {
    if (slot) view.slots[slot] = item.key;
    if (before === undefined || isAfter(before, cursorOf(item.key))) view.items.push(item);
  };
  const update: Update = (slot, change) => {
    const rowKey = view.slots[slot];
    if (rowKey === undefined) return false;
    const index = view.items.findLastIndex((item) => item.key === rowKey);
    if (index < 0) applied = "outside";
    else view.items[index] = change(view.items[index]!);
    return true;
  };
  applyEvent(view, feed, add, update);
  return applied;
}

type Add = (item: TimelineItem, slot?: string) => void;
/** False when no row holds the slot yet, so the caller adds one. */
type Update = (slot: string, change: (item: TimelineItem) => TimelineItem) => boolean;

function applyEvent(view: JobView, feed: FeedEvent, add: Add, update: Update): void {
  const { event, cursor: key, at } = feed;
  const turn = feed.turn;
  const summary = (id: TurnId | null) => (id ? view.turns.find((t) => t.id === id) : undefined);
  const nOf = (id: TurnId) => summary(id)?.n ?? 0;
  const notice = (level: "info" | "warn" | "error", text: string) => add({ key, at, kind: "notice", turn, level, text });

  switch (event.type) {
    case "job.claimed":
      view.title = event.payload.title;
      view.repo = event.payload.repo;
      return add({ key, at, kind: "queued", title: event.payload.title, repo: event.payload.repo });
    case "job.stage_changed":
      view.stage = event.payload.to;
      if (event.payload.cause === "report") return;
      return add({ key, at, kind: "stage", from: event.payload.from, to: event.payload.to, cause: event.payload.cause });
    case "job.stage_refused":
      return add({ key, at, kind: "stage_refused", from: event.payload.from, to: event.payload.to, reason: event.payload.reason });
    case "turn.requested":
      view.prompt ??= event.payload.prompt;
      view.turns.push({ id: event.payload.turn_id, n: event.payload.n, state: "pending", outcome: null, costUsd: null });
      return add({ key, at, kind: "turn", turn: event.payload.turn_id, n: event.payload.n, mark: { phase: "requested", prompt: event.payload.prompt } });
    case "turn.dispatched":
      if (event.payload.generation === 1) return;
      return add({ key, at, kind: "turn", turn: event.payload.turn_id, n: nOf(event.payload.turn_id), mark: { phase: "resumed", generation: event.payload.generation } });
    case "turn.started": {
      const t = summary(event.payload.turn_id);
      if (t) t.state = "running";
      return add({ key, at, kind: "turn", turn: event.payload.turn_id, n: nOf(event.payload.turn_id), mark: { phase: "started" } });
    }
    case "turn.ended": {
      const { turn_id, outcome, cost_usd } = event.payload;
      const t = summary(turn_id);
      if (t) Object.assign(t, { state: OUTCOMES[outcome].state, outcome, costUsd: cost_usd ?? t.costUsd });
      return add({ key, at, kind: "turn", turn: turn_id, n: nOf(turn_id), mark: { phase: "ended", outcome, text: outcomeText(outcome, view.repo), costUsd: cost_usd } });
    }
    case "pr.dispatched":
      return;
    case "pr.opened": {
      const { turn_id, number, url } = event.payload;
      view.pr = { number, url };
      return add({ key, at, kind: "pr_opened", turn: turn_id, number, url });
    }
    case "pr.failed":
      return add({ key, at, kind: "notice", turn: event.payload.turn_id, level: "error", text: `${PR_FAILURE_TEXT[event.payload.reason]}. ${event.payload.detail}` });
    case "agent.message": {
      if (!turn) return;
      const { message_id, role, text } = event.payload;
      const slot = `message:${turn}:${message_id}`;
      if (update(slot, (item) => (item.kind === "message" ? grow(item, text) : item))) return;
      return add(grow({ key, at, kind: "message" as const, turn, messageId: message_id, role, text: "", clipped: false }, text), slot);
    }
    case "agent.plan":
      if (!turn) return;
      if (update(`plan:${turn}`, (item) => (item.kind === "plan" ? { ...item, entries: event.payload.entries } : item))) return;
      return add({ key, at, kind: "plan", turn, entries: event.payload.entries }, `plan:${turn}`);
    case "tool.started": {
      if (!turn) return;
      const { call_id, title, kind, input } = event.payload;
      return add({ key, at, kind: "tool", turn, callId: call_id, title, toolKind: kind, status: "running", input, output: null, diffs: [] }, `tool:${turn}:${call_id}`);
    }
    case "tool.finished": {
      if (!turn) return;
      const { call_id, status, output, diffs } = event.payload;
      if (update(`tool:${turn}:${call_id}`, (item) => (item.kind === "tool" ? { ...item, status, output, diffs } : item))) return;
      return add({ key, at, kind: "tool", turn, callId: call_id, title: call_id, toolKind: "other", status, input: "", output, diffs }, `tool:${turn}:${call_id}`);
    }
    case "permission.decided":
      if (event.payload.decision === "allow") return;
      return notice("warn", `Denied ${event.payload.title}: ${event.payload.reason}`);
    case "stage.reported":
      if (!turn) return;
      return add({ key, at, kind: "report", turn, report: event.payload });
    case "pr.requested":
      if (!turn) return;
      return add({ key, at, kind: "pr", turn, request: event.payload });
    case "agent.usage": {
      const t = summary(turn);
      if (t && t.outcome === null) t.costUsd = event.payload.session_cost_usd;
      return;
    }
    case "control.received":
      return notice("info", `The driver received ${event.payload.control === "stop" ? "a stop" : event.payload.control === "cancel" ? "a cancel" : "a steer"} (${event.payload.control_id}).`);
    case "driver.notice":
      return notice(event.payload.level, event.payload.message || event.payload.code);
    case "driver.finished":
      if (event.payload.error) notice("error", event.payload.error);
      return;
    case "line.rejected":
      return notice("warn", `A ${event.payload.type} line was rejected (${event.payload.reason}): ${event.payload.detail}`);
    case "attempt.started":
    case "delivery.recorded":
    case "sandbox.reserved":
    case "sandbox.attached":
    case "workspace.prepared":
    case "session.ready":
    case "prompt.sent":
      return;
    default: {
      const unhandled: never = event;
      throw new Error(`the timeline has no row for ${(unhandled as { type: string }).type}`);
    }
  }
}

function grow<M extends { text: string; clipped: boolean }>(message: M, text: string): M {
  if (message.clipped) return message;
  const whole = message.text + text;
  return whole.length <= MESSAGE_TEXT_MAX ? { ...message, text: whole } : { ...message, text: clip(whole, MESSAGE_TEXT_MAX), clipped: true };
}

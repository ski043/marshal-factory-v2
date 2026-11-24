import { type Cause, isAfter, JOB_START, type JobCursor, OUTCOMES, parseCursor, type Stage, type TurnId, type TurnOutcome, type TurnState } from "@factory/core";
import type { FeedEvent } from "@factory/db";
import type { PrRequest, StageReport } from "@factory/events";

export type TurnMark = { phase: "requested"; prompt: string } | { phase: "started" } | { phase: "resumed"; generation: number } | { phase: "ended"; outcome: TurnOutcome; costUsd: number | null };

export type Diff = { path: string; added: number; removed: number };

/** One rendered row. Each is folded from stored events only: `key` is the cursor of the event that opened it. */
export type TimelineItem = { key: string; at: string } & (
  | { kind: "queued"; title: string; repo: string }
  | { kind: "stage"; from: Stage; to: Stage; cause: Cause }
  | { kind: "stage_refused"; from: Stage; to: Stage; reason: string }
  | { kind: "turn"; turn: TurnId; n: number; mark: TurnMark }
  | { kind: "message"; turn: TurnId; messageId: string; role: "assistant" | "thought"; text: string }
  | { kind: "tool"; turn: TurnId; callId: string; title: string; toolKind: string; status: "running" | "completed" | "failed"; input: string; output: string | null; diffs: Diff[] }
  | { kind: "plan"; turn: TurnId; entries: { content: string; status: string }[] }
  | { kind: "report"; turn: TurnId; report: StageReport }
  | { kind: "pr"; turn: TurnId; request: PrRequest | null }
  | { kind: "notice"; turn: TurnId | null; level: "info" | "warn" | "error"; text: string }
);

export interface TurnSummary {
  id: TurnId;
  n: number;
  state: TurnState;
  outcome: TurnOutcome | null;
  /** The turn's cost: turn.ended's, or the session's cost so far while it runs. */
  costUsd: number | null;
}

/** The job page's whole state, folded from its feed on the server and then live in the browser. Plain data, so it crosses the server/client boundary. */
export interface JobView {
  title: string | null;
  repo: string | null;
  prompt: string | null;
  stage: Stage;
  turns: TurnSummary[];
  items: TimelineItem[];
  /** The last folded event's cursor, as `<tx>-<seq>`. Anything at or before it is a duplicate. */
  cursor: string;
  events: number;
  /** Where an item that later events update lives: `message:<turn>:<id>`, `tool:<turn>:<call>`, `plan:<turn>`. */
  slots: Record<string, number>;
}

export const EMPTY_VIEW: JobView = { title: null, repo: null, prompt: null, stage: "queued", turns: [], items: [], cursor: "0-0", events: 0, slots: {} };

const cursorOf = (wire: string): JobCursor => parseCursor(wire) ?? JOB_START;

export const latestTurn = (view: JobView): TurnSummary | null => view.turns.at(-1) ?? null;

export function jobCost(view: JobView): number | null {
  const known = view.turns.map((t) => t.costUsd).filter((c): c is number => c !== null);
  return known.length === 0 ? null : Math.round(known.reduce((a, b) => a + b, 0) * 1e6) / 1e6;
}

/** Folds feed events into the view. An event at or before the view's cursor is dropped, which is what dedupes a reconnect racing the server render. */
export function foldFeed(view: JobView, events: readonly FeedEvent[]): JobView {
  let last = cursorOf(view.cursor);
  const fresh = events.filter((event) => {
    const at = cursorOf(event.cursor);
    if (!isAfter(at, last)) return false;
    last = at;
    return true;
  });
  if (fresh.length === 0) return view;
  const next: JobView = { ...view, turns: view.turns.map((t) => ({ ...t })), items: [...view.items], slots: { ...view.slots } };
  for (const event of fresh) apply(next, event);
  next.cursor = fresh.at(-1)!.cursor;
  next.events += fresh.length;
  return next;
}

function apply(view: JobView, feed: FeedEvent): void {
  const { event, cursor: key, at } = feed;
  const turn = feed.turn;
  const add = (item: TimelineItem, slot?: string) => {
    if (slot) view.slots[slot] = view.items.length;
    view.items.push(item);
  };
  const update = (slot: string, change: (item: TimelineItem) => TimelineItem): boolean => {
    const index = view.slots[slot];
    if (index === undefined) return false;
    view.items[index] = change(view.items[index]!);
    return true;
  };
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
      return add({ key, at, kind: "turn", turn: turn_id, n: nOf(turn_id), mark: { phase: "ended", outcome, costUsd: cost_usd } });
    }
    case "pr.dispatched":
      return;
    case "agent.message": {
      if (!turn) return;
      const { message_id, role, text } = event.payload;
      const slot = `message:${turn}:${message_id}`;
      if (update(slot, (item) => (item.kind === "message" ? { ...item, text: item.text + text } : item))) return;
      return add({ key, at, kind: "message", turn, messageId: message_id, role, text }, slot);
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

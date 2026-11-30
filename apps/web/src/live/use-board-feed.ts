"use client";

import { type BoardCard, inboxOf, type JobId } from "@factory/core";
import { useRef, useState } from "react";
import type { BoardFrame } from "./board-stream";
import { type FeedStatus, useEventSource } from "./use-event-source";

export interface BoardState {
  cards: BoardCard[];
  /** When this tab saw each job change stage, for the card's arrival highlight. */
  movedAt: ReadonlyMap<JobId, number>;
}

/** JSON carries dates as strings; `new Date` takes either. */
const revive = (card: BoardCard): BoardCard => ({
  ...card,
  stageAt: new Date(card.stageAt),
  live: card.live && { ...card.live, since: new Date(card.live.since) },
  attention:
    card.attention?.kind === "watching"
      ? { ...card.attention, until: new Date(card.attention.until) }
      : card.attention?.kind === "taken_over"
        ? { ...card.attention, since: new Date(card.attention.since), activeAt: new Date(card.attention.activeAt) }
        : card.attention,
  driver: card.driver && { ...card.driver, since: new Date(card.driver.since), activeAt: new Date(card.driver.activeAt) },
});

/** `now` is the inbox list's clock, so the badge counts the same held_idle items the list shows. */
export const badgeOf = (state: Pick<BoardState, "cards">, now: Date): number => inboxOf(state.cards, now).length;

const byStageAt = (a: BoardCard, b: BoardCard) => b.stageAt.getTime() - a.stageAt.getTime() || a.id.localeCompare(b.id);

/** Applies one frame. A snapshot replaces the board; an upsert or a remove edits it by job id, so a card never shows twice. */
export function foldBoard(state: BoardState, frame: BoardFrame, receivedAt: number): BoardState {
  if (frame.type === "snapshot") return { cards: frame.cards.map(revive).sort(byStageAt), movedAt: state.movedAt };
  const byId = new Map(state.cards.map((card) => [card.id, card]));
  const movedAt = new Map(state.movedAt);
  if (frame.type === "remove") for (const id of frame.ids) byId.delete(id);
  else
    for (const wire of frame.cards) {
      const card = revive(wire);
      const before = byId.get(card.id);
      if (before && before.stage !== card.stage) movedAt.set(card.id, receivedAt);
      byId.set(card.id, card);
    }
  return { cards: [...byId.values()].sort(byStageAt), movedAt };
}

declare global {
  interface Window {
    __factoryBoardLag?: { job: string; stage: string; stageAt: string; receivedAt: number; lagMs: number }[];
  }
}

/** Logs `receive − stage_at` for each card this frame moved to a new stage. */
function recordLag(before: BoardState, after: BoardState, receivedAt: number) {
  for (const [id, at] of after.movedAt) {
    if (at !== receivedAt || before.movedAt.get(id) === at) continue;
    const card = after.cards.find((c) => c.id === id);
    if (!card) continue;
    const lagMs = receivedAt - card.stageAt.getTime();
    const log = (window.__factoryBoardLag ??= []);
    if (log.length < 10_000) log.push({ job: id, stage: card.stage, stageAt: card.stageAt.toISOString(), receivedAt, lagMs });
    console.debug(`[board] ${card.key} → ${card.stage} receive − stage_at = ${lagMs} ms`);
  }
}

export function useBoardFeed(initial: BoardCard[]): BoardState & { status: FeedStatus } {
  const [state, setState] = useState<BoardState>(() => ({ cards: [...initial].sort(byStageAt), movedAt: new Map() }));
  const current = useRef(state);
  const status = useEventSource(
    "board",
    () => "/api/board/stream",
    (data) => {
      const receivedAt = Date.now();
      const next = foldBoard(current.current, JSON.parse(data) as BoardFrame, receivedAt);
      recordLag(current.current, next, receivedAt);
      current.current = next;
      setState(next);
    },
  );
  return { ...state, status };
}

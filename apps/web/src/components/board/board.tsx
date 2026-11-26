"use client";

import { BOARD_COLUMNS, type BoardCard } from "@factory/core";
import { LayoutGroup, MotionConfig } from "motion/react";
import { cn } from "@/lib/utils";
import { useBoardFeed } from "../../live/use-board-feed";
import type { FeedStatus } from "../../live/use-event-source";
import { useNow } from "../../live/use-now";
import { Column } from "./column";

const DOT: Record<FeedStatus, { text: string; tone: string }> = {
  live: { text: "Live", tone: "bg-success" },
  connecting: { text: "Connecting", tone: "bg-warning animate-pulse" },
  reconnecting: { text: "Connecting", tone: "bg-warning animate-pulse" },
  signed_out: { text: "Off", tone: "bg-muted-foreground/40" },
};

export function LiveDot({ status }: { status: FeedStatus }) {
  const dot = DOT[status];
  return (
    <span data-board-status={status} className="flex items-center gap-1.5 text-xs text-muted-foreground" aria-live="polite">
      <span aria-hidden className={cn("size-1.5 rounded-full transition-colors", dot.tone)} />
      {dot.text}
    </span>
  );
}

export function Board({ initial }: { initial: BoardCard[] }) {
  const { cards, movedAt, status } = useBoardFeed(initial);
  const now = useNow();
  const columns = BOARD_COLUMNS.filter((stage) => stage !== "failed" || cards.some((card) => card.stage === "failed"));
  return (
    <section aria-labelledby="board" className="flex min-w-0 flex-col gap-3">
      <h2 id="board" className="text-sm font-medium text-muted-foreground">
        Board
      </h2>
      <MotionConfig reducedMotion="user">
        <LayoutGroup>
          <div className="-mx-4 flex snap-x snap-mandatory scroll-px-4 gap-3 overflow-x-auto px-4 pb-2 sm:snap-none">
            {columns.map((stage) => (
              <Column key={stage} stage={stage} cards={cards.filter((card) => card.stage === stage)} now={now} movedAt={movedAt} />
            ))}
          </div>
        </LayoutGroup>
      </MotionConfig>
      <footer className="flex justify-end">
        <LiveDot status={status} />
      </footer>
    </section>
  );
}

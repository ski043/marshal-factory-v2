"use client";

import type { BoardCard as Card, JobId, Stage } from "@factory/core";
import { AnimatePresence } from "motion/react";
import { useState } from "react";
import { cn } from "@/lib/utils";
import { BoardCard } from "./board-card";
import { STAGE_META } from "./stage-meta";

/** Terminal columns show the most recent cards until "Show all". */
const TERMINAL_LIMIT = 20;
const TERMINAL: ReadonlySet<Stage> = new Set(["merged", "failed"]);

/** Cards arrive newest first. Queued cards wait for a slot in claim order, so that column lists the oldest first. */
const inColumnOrder = (stage: Stage, cards: Card[]) => (stage === "queued" ? [...cards].reverse() : cards);

export function Column({ stage, cards: arrived, now, movedAt }: { stage: Stage; cards: Card[]; now: number | null; movedAt: ReadonlyMap<JobId, number> }) {
  const [all, setAll] = useState(false);
  const cards = inColumnOrder(stage, arrived);
  const capped = TERMINAL.has(stage) && !all && cards.length > TERMINAL_LIMIT;
  const shown = capped ? cards.slice(0, TERMINAL_LIMIT) : cards;
  const meta = STAGE_META[stage];
  return (
    <section data-column={stage} aria-label={meta.label} className="flex w-80 shrink-0 snap-start flex-col rounded-xl bg-muted/50">
      <header className="flex h-10 shrink-0 items-center gap-2 px-3 text-sm font-medium">
        <span aria-hidden className={cn("size-2 rounded-full", meta.dot)} />
        {meta.label}
        <span className="text-xs font-normal text-muted-foreground tabular-nums">{cards.length}</span>
      </header>
      <ul className="flex min-h-24 flex-col gap-2 px-2 pb-2">
        <AnimatePresence initial={false} mode="popLayout">
          {shown.map((card) => (
            <BoardCard key={card.id} card={card} now={now} movedAt={movedAt.get(card.id)} />
          ))}
        </AnimatePresence>
      </ul>
      {capped ? (
        <button type="button" onClick={() => setAll(true)} className="mx-2 mb-2 rounded-md py-1.5 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground">
          Show all {cards.length}
        </button>
      ) : null}
    </section>
  );
}

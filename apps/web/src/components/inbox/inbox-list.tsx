"use client";

import { inboxOf } from "@factory/core";
import { InboxIcon } from "lucide-react";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { LiveDot } from "@/components/board/board";
import { useBoard } from "../../live/board-provider";
import { useNow } from "../../live/use-now";
import { InboxRow } from "./inbox-row";

export function InboxList() {
  const { cards, status, readAt } = useBoard();
  const now = useNow();
  const at = new Date(now ?? readAt);
  const items = inboxOf(cards, at);
  return (
    <section aria-label="Inbox items" className="flex flex-col gap-3">
      {items.length === 0 ? (
        <Empty className="border">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <InboxIcon />
            </EmptyMedia>
            <EmptyTitle>Nothing needs you</EmptyTitle>
            <EmptyDescription>Questions, PRs to review, failed jobs and failed reverts show up here.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <ol className="flex flex-col gap-3">
          {items.map((item) => (
            <InboxRow key={item.key} item={item} now={now} at={at} />
          ))}
        </ol>
      )}
      <footer className="flex justify-end">
        <LiveDot status={status} />
      </footer>
    </section>
  );
}

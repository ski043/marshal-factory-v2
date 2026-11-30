"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { buttonVariants } from "@/components/ui/button";
import { useBoard } from "../../live/board-provider";
import { badgeOf } from "../../live/use-board-feed";
import { useNow } from "../../live/use-now";

export function InboxLink() {
  const board = useBoard();
  const count = badgeOf(board, new Date(useNow() ?? board.readAt));
  const here = usePathname() === "/inbox";
  return (
    <Link href="/inbox" aria-current={here ? "page" : undefined} aria-label={count > 0 ? `Inbox, ${count} need you` : "Inbox"} className={buttonVariants({ variant: here ? "secondary" : "ghost", size: "sm" })}>
      Inbox
      {count > 0 ? (
        <span data-inbox-badge={count} className="min-w-5 rounded-full bg-primary px-1.5 text-center text-xs font-semibold leading-5 text-primary-foreground tabular-nums">
          {count}
        </span>
      ) : null}
    </Link>
  );
}

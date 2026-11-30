"use client";

import type { BoardCard } from "@factory/core";
import { createContext, type ReactNode, use } from "react";
import { type BoardState, useBoardFeed } from "./use-board-feed";
import type { FeedStatus } from "./use-event-source";

type Board = BoardState & { status: FeedStatus };

const BoardFeed = createContext<Board | null>(null);

/** The dashboard's one board stream: the board, the inbox and the nav badge read it. */
export function BoardProvider({ initial, children }: { initial: BoardCard[]; children: ReactNode }) {
  return <BoardFeed value={useBoardFeed(initial)}>{children}</BoardFeed>;
}

export function useBoard(): Board {
  const board = use(BoardFeed);
  if (!board) throw new Error("useBoard needs the dashboard layout's BoardProvider");
  return board;
}

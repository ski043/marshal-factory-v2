"use client";

import type { BoardCard } from "@factory/core";
import { createContext, type ReactNode, use } from "react";
import { type BoardState, useBoardFeed } from "./use-board-feed";
import type { FeedStatus } from "./use-event-source";

type Board = BoardState & { status: FeedStatus; readAt: number };

const BoardFeed = createContext<Board | null>(null);

/** `readAt` is the server clock of the first read. The inbox asks with it until the client clock starts, so the server HTML counts what the client will. */
export function BoardProvider({ initial, readAt, children }: { initial: BoardCard[]; readAt: number; children: ReactNode }) {
  return <BoardFeed value={{ ...useBoardFeed(initial), readAt }}>{children}</BoardFeed>;
}

export function useBoard(): Board {
  const board = use(BoardFeed);
  if (!board) throw new Error("useBoard needs the dashboard layout's BoardProvider");
  return board;
}

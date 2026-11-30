import { z } from "zod";
import type { BoardCard } from "./board";
import { mergeIdOf } from "./effects";

export const INBOX_KINDS = ["question", "review", "failed", "revert_failed", "idle"] as const;
export type InboxKind = (typeof INBOX_KINDS)[number];
export const INBOX_RANK: Readonly<Record<InboxKind, number>> = { question: 0, revert_failed: 0, review: 1, idle: 1, failed: 2 };

/** `<kind>:<job>#<attempt>:<instance>`. The instance is the fact that made the item, so an item that comes back after a dismiss has a new key. */
export const ItemKey = z.string().min(1).max(400).brand<"ItemKey">();
export type ItemKey = z.infer<typeof ItemKey>;

export type InboxAction = "answer" | "approve_merge" | "request_changes" | "retry_job" | "retry_revert" | "steer" | "dismiss";
export const INBOX_ACTIONS: Readonly<Record<InboxKind, readonly InboxAction[]>> = {
  question: ["answer"],
  review: ["approve_merge", "request_changes", "dismiss"],
  failed: ["retry_job", "dismiss"],
  revert_failed: ["retry_revert", "dismiss"],
  idle: ["steer", "dismiss"],
};

export interface InboxItem {
  key: ItemKey;
  kind: InboxKind;
  since: Date;
  card: BoardCard;
}

type ItemSource = Omit<BoardCard, "acts">;

function subjectOf(card: ItemSource): { kind: InboxKind; instance: string } | null {
  // On the stage, not the attention: a job stopped after a done turn has no attention and still offers Retry.
  if (card.stage === "failed") return card.stageEventId === null ? null : { kind: "failed", instance: card.stageEventId };
  const attention = card.attention;
  if (attention === null) return null;
  switch (attention.kind) {
    case "question":
      return { kind: "question", instance: attention.id };
    case "pr_failed":
      return { kind: "question", instance: attention.turn };
    case "would_merge":
    case "handover":
      return { kind: "review", instance: attention.headSha };
    case "revert_failed":
      return { kind: "revert_failed", instance: mergeIdOf(card.id, card.attempt) };
    case "interrupted":
      return { kind: "idle", instance: attention.turn };
    case "stopping":
    case "failed":
    case "closed":
    case "slot":
    case "merging":
    case "watching":
    case "reverting":
    case "reverted":
    case "red_preexisting":
      return null;
  }
}

function itemOf(card: ItemSource): { key: ItemKey; kind: InboxKind } | null {
  const subject = subjectOf(card);
  if (!subject) return null;
  const key = ItemKey.parse(`${subject.kind}:${card.id}#${card.attempt}:${subject.instance}`);
  return key === card.dismissedItem ? null : { key, kind: subject.kind };
}

/** The key Dismiss names, or null when the card shows no item a person may dismiss. */
export function dismissibleItemOf(card: ItemSource): ItemKey | null {
  const item = itemOf(card);
  return item && INBOX_ACTIONS[item.kind].includes("dismiss") ? item.key : null;
}

/** Pure. At most one item per card. */
export function inboxItemOf(card: BoardCard): InboxItem | null {
  const item = itemOf(card);
  return item && { ...item, since: card.stageAt, card };
}

export const inboxOf = (cards: readonly BoardCard[]): InboxItem[] =>
  cards
    .flatMap((card) => inboxItemOf(card) ?? [])
    .sort((a, b) => INBOX_RANK[a.kind] - INBOX_RANK[b.kind] || a.since.getTime() - b.since.getTime() || a.key.localeCompare(b.key));

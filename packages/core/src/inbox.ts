import { z } from "zod";
import type { BoardCard } from "./board";
import { mergeIdOf } from "./effects";
import { DRIVER_IDLE_MS } from "./takeover";

export const INBOX_KINDS = ["question", "review", "failed", "revert_failed", "idle", "held_idle"] as const;
export type InboxKind = (typeof INBOX_KINDS)[number];
export const INBOX_FAILED_MAX_AGE_MS = 7 * 24 * 3_600_000;
export const INBOX_RANK: Readonly<Record<InboxKind, number>> = { question: 0, revert_failed: 0, review: 1, idle: 1, held_idle: 1, failed: 2 };

/** `<kind>:<job>#<attempt>:<instance>`. The instance is the fact that made the item, so an item that comes back after a dismiss has a new key. */
export const ItemKey = z.string().min(1).max(1000).brand<"ItemKey">();
export type ItemKey = z.infer<typeof ItemKey>;

export type InboxAction = "answer" | "approve_merge" | "request_changes" | "retry_job" | "retry_revert" | "steer" | "stop" | "hand_back" | "dismiss";
export const INBOX_ACTIONS: Readonly<Record<InboxKind, readonly InboxAction[]>> = {
  question: ["answer"],
  review: ["approve_merge", "request_changes", "dismiss"],
  failed: ["retry_job", "dismiss"],
  revert_failed: ["retry_revert", "dismiss"],
  idle: ["steer", "stop", "dismiss"],
  held_idle: ["hand_back", "dismiss"],
};

export interface InboxItem {
  key: ItemKey;
  kind: InboxKind;
  since: Date;
  card: BoardCard;
}

type ItemSource = Omit<BoardCard, "acts">;

function subjectOf(card: ItemSource, now: Date): { kind: InboxKind; instance: string } | null {
  if (card.stage === "failed") return card.stageEventId === null || now.getTime() - card.stageAt.getTime() > INBOX_FAILED_MAX_AGE_MS ? null : { kind: "failed", instance: card.stageEventId };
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
      return { kind: "revert_failed", instance: `${mergeIdOf(card.id, card.attempt)}${attention.retried ? ":retry" : ""}` };
    case "interrupted":
      return { kind: "idle", instance: attention.turn };
    case "taken_over":
      return now.getTime() - attention.activeAt.getTime() >= DRIVER_IDLE_MS ? { kind: "held_idle", instance: attention.since.toISOString() } : null;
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

function itemOf(card: ItemSource, now: Date): { key: ItemKey; kind: InboxKind } | null {
  const subject = subjectOf(card, now);
  if (!subject) return null;
  const key = ItemKey.parse(`${subject.kind}:${card.id}#${card.attempt}:${subject.instance}`);
  return key === card.dismissedItem ? null : { key, kind: subject.kind };
}

/** Reads back the attempt and instance of an item key. Instances never hold `#`, so the last one ends the job id. */
export function itemKeyParts(key: ItemKey): { attempt: number; instance: string } | null {
  const match = /#(\d+):([^#]*)$/.exec(key);
  return match ? { attempt: Number(match[1]), instance: match[2] ?? "" } : null;
}

export function dismissibleItemOf(card: ItemSource, now: Date): ItemKey | null {
  const item = itemOf(card, now);
  return item && INBOX_ACTIONS[item.kind].includes("dismiss") ? item.key : null;
}

export function inboxItemOf(card: BoardCard, now: Date): InboxItem | null {
  const item = itemOf(card, now);
  return item && { ...item, since: card.stageAt, card };
}

export const inboxOf = (cards: readonly BoardCard[], now: Date): InboxItem[] =>
  cards
    .flatMap((card) => inboxItemOf(card, now) ?? [])
    .sort((a, b) => INBOX_RANK[a.kind] - INBOX_RANK[b.kind] || a.since.getTime() - b.since.getTime() || a.key.localeCompare(b.key));

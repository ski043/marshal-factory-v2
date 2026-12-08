import { type BoardCard, cleanText, HARNESSES, type InboxItem, isSlackKind, type ItemKey, itemKeyParts, jobPath, type SlackKind, type SlackNotice } from "@factory/core";
import { clip, PR_FAILURE_HINTS, StoredPrFailure } from "@factory/events";
import { createHash } from "node:crypto";
import { escapeClip, escapeMrkdwn, type SlackBlock, type SlackElement } from "./blocks";
import { SLACK_ACTIONS } from "./request";

export interface SlackMessage {
  text: string;
  blocks: SlackBlock[];
}

export interface NoticeFacts {
  baseUrl: string;
}

export type NoticeStatus = { kind: "pending" | "resolved"; text: string } | null;

export const NOTICE_EVENT = "factory_notice";

export const slackRowId = (key: ItemKey) => createHash("sha256").update(key).digest("hex").slice(0, 16);

const EMOJI: Record<SlackKind, string> = { question: "❓", review: "👀", failed: "❌", revert_failed: "🚨" };
const LABELS: Record<SlackKind, string> = { question: "Question", review: "Ready for review", failed: "Failed", revert_failed: "Revert failed" };

const HEADER_MAX = 150;
const SECTION_MAX = 3_000;
const TEXT_MAX = 300;

const labelOf = (item: InboxItem) => (item.card.attention?.kind === "pr_failed" ? "Pull request failed" : LABELS[item.kind as SlackKind]);

function reasonOf(card: BoardCard): string {
  const attention = card.attention;
  switch (attention?.kind) {
    case "question":
      return [attention.text, ...attention.options.map((option, i) => `${i + 1}. ${option}`)].join("\n");
    case "pr_failed": {
      const reason = StoredPrFailure.safeParse(attention.reason);
      return `${reason.success ? PR_FAILURE_HINTS[reason.data] : "The pull request could not be opened."} Retry it on the job page.`;
    }
    case "would_merge":
      return "The pull request is ready to merge.";
    case "handover":
      return attention.reason;
    case "revert_failed":
      return attention.reason;
    case "failed":
      return attention.setup ? `Setup failed at ${attention.setup.step}.` : `The agent's turn ended ${attention.outcome.replaceAll("_", " ")}.`;
    default:
      return "The job failed.";
  }
}

const button = (text: string, action_id: string, url: string): SlackElement => ({ type: "button", text: { type: "plain_text", text }, action_id, url });

/** Titles and reasons come from agents and issue authors, so they are cleaned like any displayed text, then escaped for mrkdwn. */
export function renderNotice(item: InboxItem, facts: NoticeFacts, status: NoticeStatus = null): SlackMessage {
  const kind = item.kind as SlackKind;
  const { card } = item;
  const title = cleanText(card.title).replace(/\s+/g, " ").trim();
  const reason = cleanText(reasonOf(card)).trim();
  const lead = status ? `*${escapeMrkdwn(status.text)}*` : `*${labelOf(item)}:* `;
  const line = status ? lead : lead + escapeClip(reason, SECTION_MAX - lead.length);
  const links = [
    button("Open in dashboard", SLACK_ACTIONS.open, new URL(jobPath(card.id), facts.baseUrl).href),
    ...(card.pr ? [button("Pull request", SLACK_ACTIONS.pr, card.pr.url)] : []),
  ];
  return {
    text: escapeClip(`${EMOJI[kind]} ${title}: ${status?.text ?? reason}`, TEXT_MAX),
    blocks: [
      { type: "header", text: { type: "plain_text", text: clip(`${EMOJI[kind]} ${title}`, HEADER_MAX), emoji: true } },
      { type: "section", text: { type: "mrkdwn", text: line } },
      { type: "context", elements: [{ type: "mrkdwn", text: escapeMrkdwn(`${card.repo} · ${HARNESSES[card.harness].label} · ${card.key}`) }] },
      { type: "actions", block_id: slackRowId(item.key), elements: links },
    ],
  };
}

const FINGERPRINT_FACTS: NoticeFacts = { baseUrl: "https://factory.invalid" };

export function slackNoticeOf(item: InboxItem): SlackNotice | null {
  if (!isSlackKind(item.kind)) return null;
  const fingerprint = createHash("sha256").update(JSON.stringify(renderNotice(item, FINGERPRINT_FACTS))).digest("hex").slice(0, 32);
  return { key: item.key, kind: item.kind, item, fingerprint };
}

export const NO_LONGER_NEEDED = "No longer needs you";

export interface ResolutionFacts {
  card: BoardCard | null;
  /** The question the item asked has a recorded answer. */
  answered: boolean;
}

/** Names what happened only when the job shows it. A stop, a takeover or an item that just went away reads as no longer needing anyone. */
export function resolutionOf(kind: SlackKind, key: ItemKey, { card, answered }: ResolutionFacts): string {
  if (!card) return NO_LONGER_NEEDED;
  if (card.dismissedItem === key) return "Dismissed";
  const failed = card.stage === "failed" && card.stageCause !== "stop";
  switch (kind) {
    case "question":
      if (answered) return "✅ Answered";
      return failed ? "❌ Failed" : NO_LONGER_NEEDED;
    case "review":
      if (card.stage === "merged") return "✅ Merged";
      if (card.attention?.kind === "merging") return "✅ Approved, merging";
      if (failed) return "❌ Failed";
      return card.stage !== "pr" && card.stageCause === "changes" ? "↩️ Changes requested" : NO_LONGER_NEEDED;
    case "failed":
      return card.attempt > (itemKeyParts(key)?.attempt ?? card.attempt) ? "🔁 Retried" : NO_LONGER_NEEDED;
    case "revert_failed":
      return card.attention?.kind === "reverting" ? "🔁 Retrying the revert" : NO_LONGER_NEEDED;
  }
}

export function renderResolved(row: { itemKey: ItemKey; kind: SlackKind }, card: BoardCard | null, resolution: string, facts: NoticeFacts): SlackMessage {
  if (card) return renderNotice({ key: row.itemKey, kind: row.kind, since: card.stageAt, card }, facts, { kind: "resolved", text: resolution });
  return { text: escapeMrkdwn(resolution), blocks: [{ type: "section", text: { type: "mrkdwn", text: `*${escapeMrkdwn(resolution)}* · ${LABELS[row.kind]}` } }] };
}

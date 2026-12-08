import { type BoardCard, HARNESSES, type InboxItem, isSlackKind, type ItemKey, jobPath, type SlackKind, type SlackNotice } from "@factory/core";
import { clip } from "@factory/events";
import { createHash } from "node:crypto";
import { escapeMrkdwn, type SlackBlock, type SlackElement } from "./blocks";
import { SLACK_ACTIONS } from "./request";

export interface SlackMessage {
  text: string;
  blocks: SlackBlock[];
}

export interface NoticeFacts {
  baseUrl: string;
  secrets: readonly string[];
}

export type NoticeStatus = { kind: "pending" | "resolved"; text: string } | null;

export const NOTICE_EVENT = "factory_notice";

export const slackRowId = (key: ItemKey) => createHash("sha256").update(key).digest("hex").slice(0, 16);

const EMOJI: Record<SlackKind, string> = { question: "❓", review: "👀", failed: "❌", revert_failed: "🚨" };
const LABELS: Record<SlackKind, string> = { question: "Question", review: "Ready for review", failed: "Failed", revert_failed: "Revert failed" };

const HEADER_MAX = 150;
const REASON_MAX = 2_000;
const TEXT_MAX = 300;

const SECRET_PATTERNS = [
  /xox[abposr]-[A-Za-z0-9-]{10,}/g,
  /xapp-[A-Za-z0-9-]{10,}/g,
  /gh[pousr]_[A-Za-z0-9]{20,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /sk-[A-Za-z0-9_-]{20,}/g,
  /lin_(?:api|oauth)_[A-Za-z0-9]{20,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
];

export function redact(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const secret of secrets) if (secret.length >= 8) out = out.split(secret).join("[redacted]");
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, "[redacted]");
  return out;
}

function reasonOf(card: BoardCard): string {
  const attention = card.attention;
  switch (attention?.kind) {
    case "question":
      return [attention.text, ...attention.options.map((option, i) => `${i + 1}. ${option}`)].join("\n");
    case "pr_failed":
      return `Opening the pull request failed: ${attention.reason}`;
    case "would_merge":
      return "The pull request is ready to merge.";
    case "handover":
      return attention.reason;
    case "revert_failed":
      return attention.reason;
    case "failed":
      return attention.setup ? `Setup failed at ${attention.setup.step}.` : `The agent's turn ended ${attention.outcome.replaceAll("_", " ")}.`;
    default:
      return card.stage === "failed" ? "The job failed." : LABELS.question;
  }
}

const button = (text: string, action_id: string, url: string): SlackElement => ({ type: "button", text: { type: "plain_text", text }, action_id, url });

export function renderNotice(item: InboxItem, facts: NoticeFacts, status: NoticeStatus = null): SlackMessage {
  const kind = item.kind as SlackKind;
  const { card } = item;
  const clean = (text: string) => redact(text, facts.secrets).trim();
  const title = clean(card.title).replace(/\s+/g, " ");
  const reason = clip(clean(reasonOf(card)), REASON_MAX);
  const line = status ? `*${escapeMrkdwn(status.text)}* · ${LABELS[kind]}` : `*${LABELS[kind]}:* ${escapeMrkdwn(reason)}`;
  const links = [
    button("Open in dashboard", SLACK_ACTIONS.open, new URL(jobPath(card.id), facts.baseUrl).href),
    ...(card.pr ? [button("Pull request", SLACK_ACTIONS.pr, card.pr.url)] : []),
  ];
  return {
    text: clip(`${EMOJI[kind]} ${title}: ${status?.text ?? reason}`, TEXT_MAX),
    blocks: [
      { type: "header", text: { type: "plain_text", text: clip(`${EMOJI[kind]} ${title}`, HEADER_MAX), emoji: true } },
      { type: "section", text: { type: "mrkdwn", text: line } },
      { type: "context", elements: [{ type: "mrkdwn", text: escapeMrkdwn(`${card.repo} · ${HARNESSES[card.harness].label} · ${card.key}`) }] },
      { type: "actions", block_id: slackRowId(item.key), elements: links },
    ],
  };
}

const FINGERPRINT_FACTS: NoticeFacts = { baseUrl: "https://factory.invalid", secrets: [] };

export function slackNoticeOf(item: InboxItem): SlackNotice | null {
  if (!isSlackKind(item.kind)) return null;
  const fingerprint = createHash("sha256").update(JSON.stringify(renderNotice(item, FINGERPRINT_FACTS))).digest("hex").slice(0, 32);
  return { key: item.key, kind: item.kind, job: item.card.id, fingerprint };
}

export function resolutionOf(kind: SlackKind, key: ItemKey, card: BoardCard | null): string {
  if (!card) return "Resolved";
  if (card.dismissedItem === key) return "Dismissed";
  switch (kind) {
    case "question":
      return card.stage === "failed" ? "❌ Failed" : "✅ Answered";
    case "review":
      if (card.stage === "merged") return "✅ Merged";
      if (card.attention?.kind === "merging") return "✅ Approved, merging";
      if (card.stage === "failed") return "❌ Failed";
      return card.stage === "pr" ? "Moved on" : "↩️ Changes requested";
    case "failed":
      return card.stage === "failed" ? "Moved on" : "🔁 Retried";
    case "revert_failed":
      return card.attention?.kind === "reverting" ? "🔁 Retrying the revert" : "Resolved";
  }
}

export function renderResolved(row: { itemKey: ItemKey; kind: SlackKind }, card: BoardCard | null, resolution: string, facts: NoticeFacts): SlackMessage {
  if (card) return renderNotice({ key: row.itemKey, kind: row.kind, since: card.stageAt, card }, facts, { kind: "resolved", text: resolution });
  return { text: resolution, blocks: [{ type: "section", text: { type: "mrkdwn", text: `*${escapeMrkdwn(resolution)}* · ${LABELS[row.kind]}` } }] };
}

import { clip } from "@factory/events";
import { COMPOSER_BLOCKS, SLACK_ACTIONS, SLACK_COMMAND } from "./request";

type PlainText = { type: "plain_text"; text: string; emoji?: boolean };
type Mrkdwn = { type: "mrkdwn"; text: string };
type Option = { text: PlainText; value: string };
export type SlackElement =
  | { type: "button"; text: PlainText; action_id: string; value?: string; url?: string; style?: "primary" | "danger"; confirm?: { title: PlainText; text: Mrkdwn; confirm: PlainText; deny: PlainText } }
  | { type: "plain_text_input"; action_id: string; multiline?: boolean; initial_value?: string; max_length?: number; placeholder?: PlainText; dispatch_action_config?: { trigger_actions_on: ("on_enter_pressed" | "on_character_entered")[] } }
  | { type: "static_select"; action_id: string; options: Option[]; initial_option?: Option; placeholder?: PlainText };
export type SlackBlock =
  | { type: "header"; text: PlainText }
  | { type: "section"; text: Mrkdwn }
  | { type: "context"; elements: Mrkdwn[] }
  | { type: "actions"; block_id?: string; elements: SlackElement[] }
  | { type: "input"; block_id: string; label: PlainText; element: SlackElement; dispatch_action?: boolean; optional?: boolean };

export interface SlackReply {
  response_type?: "ephemeral" | "in_channel";
  replace_original?: boolean;
  text: string;
  blocks?: SlackBlock[];
}

const INPUT_MAX = 3000;
const OPTIONS_MAX = 100;
const OPTION_TEXT_MAX = 75;

const plain = (text: string): PlainText => ({ type: "plain_text", text });
const section = (text: string): SlackBlock => ({ type: "section", text: { type: "mrkdwn", text } });

export const escapeMrkdwn = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export function escapeClip(text: string, max: number): string {
  const escaped = escapeMrkdwn(text);
  if (escaped.length <= max) return escaped;
  const cut = escaped
    .slice(0, max - 1)
    .replace(PARTIAL_ENTITY, "")
    .replace(LONE_HIGH_SURROGATE, "");
  return `${cut}…`;
}

const PARTIAL_ENTITY = /&[a-z]{0,3}$/;
const LONE_HIGH_SURROGATE = /[\ud800-\udbff]$/;

const decodeEntities = (text: string) => text.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");

export function fromMrkdwn(text: string): string {
  return decodeEntities(
    text.replace(/<([^<>]+)>/g, (_, inner: string) => {
      const [target = "", label] = inner.split("|", 2);
      if (target.startsWith("@") || target.startsWith("#")) return `${target[0]}${label ?? target.slice(1)}`;
      if (target.startsWith("!")) return label ?? `@${target.slice(1)}`;
      return label && label !== target ? `${label} (${target})` : target;
    }),
  );
}

export function shortcutTask(text: string, permalink: string): string {
  const from = `\n\nFrom Slack: ${permalink}`;
  return `${clip(fromMrkdwn(text).trim(), INPUT_MAX - from.length)}${from}`.trim();
}

export const ephemeral = (text: string, blocks?: SlackBlock[]): SlackReply => ({ response_type: "ephemeral", replace_original: false, text, ...(blocks ? { blocks } : {}) });

export const USAGE = [
  `\`${SLACK_COMMAND}\` opens a form that files a job.`,
  `\`${SLACK_COMMAND} <what to build>\` opens it with that task filled in.`,
  "*Send to factory* in a message's ⋯ menu files that message, with a link back to it.",
  `\`${SLACK_COMMAND} help\` shows this.`,
].join("\n");

export function linkPrompt(linkUrl: string): SlackReply {
  const text = "Link your Slack account to your factory account first. Then try again.";
  return ephemeral(text, [
    section(text),
    { type: "actions", elements: [{ type: "button", text: plain("Link your account"), url: linkUrl, action_id: SLACK_ACTIONS.link, style: "primary" }] },
  ]);
}

export interface ComposerInput {
  externalId: string;
  task: string;
  repos: readonly string[];
  heading: string;
}

export function composer({ externalId, task, repos, heading }: ComposerInput): SlackReply {
  const options = repos.slice(0, OPTIONS_MAX).map((repo): Option => ({ text: plain(clip(repo, OPTION_TEXT_MAX)), value: repo }));
  const only = options.length === 1 ? options[0] : undefined;
  const initial = clip(task.trim(), INPUT_MAX);
  return ephemeral(heading, [
    section(escapeMrkdwn(heading)),
    {
      type: "input",
      block_id: COMPOSER_BLOCKS.task,
      label: plain("Task"),
      element: { type: "plain_text_input", action_id: COMPOSER_BLOCKS.task, multiline: true, max_length: INPUT_MAX, ...(initial ? { initial_value: initial } : {}) },
    },
    {
      type: "input",
      block_id: COMPOSER_BLOCKS.repo,
      label: plain("Repository"),
      element: { type: "static_select", action_id: COMPOSER_BLOCKS.repo, placeholder: plain("Pick a repository"), options, ...(only ? { initial_option: only } : {}) },
    },
    { type: "actions", block_id: COMPOSER_BLOCKS.file, elements: [{ type: "button", text: plain("File"), action_id: SLACK_ACTIONS.file, value: externalId, style: "primary" }] },
  ]);
}

export function noRepos(reposUrl: string): SlackReply {
  return ephemeral(`No repository is enabled yet. Add one on ${reposUrl}.`);
}

export function filed(kind: "filed" | "already_filed", title: string, jobUrl: string): SlackReply {
  const lead = kind === "filed" ? "Filed" : "Already filed";
  const text = `${lead} · ${title}`;
  return {
    replace_original: true,
    text,
    blocks: [
      section(`*${lead}* · ${escapeMrkdwn(title)}`),
      { type: "actions", elements: [{ type: "button", text: plain("Open in dashboard"), url: jobUrl, action_id: SLACK_ACTIONS.open }] },
    ],
  };
}

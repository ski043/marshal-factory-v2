import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { parseInboxActionId, type SlackPress } from "./actions";

export const SLACK_MAX_SKEW_SECONDS = 300;
export const SLACK_REQUEST_MAX_BYTES = 1024 * 1024;

export const SLACK_COMMAND = "/factory";
export const SLACK_SHORTCUT = "send_to_factory";

/** A link button's click reaches the interactions route too, and is ignored. */
export const SLACK_ACTIONS = { file: "factory:file", link: "factory:link", open: "factory:open", pr: "factory:pr" } as const;
export const COMPOSER_BLOCKS = { task: "task", repo: "repo", file: "file" } as const;

export function hasFreshSignatureHeaders(headers: Headers, now: Date): boolean {
  const timestamp = headers.get("x-slack-request-timestamp") ?? "";
  if (!/^\d{1,12}$/.test(timestamp) || !/^v0=[0-9a-f]{64}$/.test(headers.get("x-slack-signature") ?? "")) return false;
  return Math.abs(now.getTime() / 1000 - Number(timestamp)) <= SLACK_MAX_SKEW_SECONDS;
}

export function verifySlackSignature(headers: Headers, body: Uint8Array, signingSecret: string, now: Date): boolean {
  if (!signingSecret || !hasFreshSignatureHeaders(headers, now)) return false;
  const timestamp = headers.get("x-slack-request-timestamp") ?? "";
  const signature = headers.get("x-slack-signature") ?? "";
  const expected = Buffer.from(`v0=${createHmac("sha256", signingSecret).update(`v0:${timestamp}:`).update(body).digest("hex")}`);
  const given = Buffer.from(signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

export interface SlackWho {
  team: string;
  user: string;
}

interface Interaction {
  who: SlackWho;
  triggerId: string;
  responseUrl: string;
}

export type SlackRequest =
  | (Interaction & { kind: "command"; text: string })
  | (Interaction & { kind: "shortcut"; message: { channel: string; ts: string; text: string }; permalink: string })
  | (Interaction & { kind: "file"; externalId: string; task: string; repo: string | null })
  | (Interaction & { kind: "act"; rowId: string; press: SlackPress })
  | { kind: "ignore"; why: "other_command" | "other_interaction" | "malformed" };

const ROW_ID = /^[0-9a-f]{16}$/;
const FILING_ID = /^(?:cmd\/\d+\.\d+\.[0-9a-f]+|[CDG][A-Z0-9]{2,20}\/\d{10}\.\d{6}\/\d+\.\d+\.[0-9a-f]+)$/;
export const commandExternalId = (triggerId: string) => `cmd/${triggerId}`;
export const shortcutExternalId = (channel: string, ts: string, triggerId: string) => `${channel}/${ts}/${triggerId}`;

export const messagePermalink = (teamDomain: string, channel: string, ts: string) => `https://${teamDomain}.slack.com/archives/${channel}/p${ts.replace(".", "")}`;

const Id = z.string().regex(/^[A-Z0-9]{2,30}$/);
const TriggerId = z.string().regex(/^\d+\.\d+\.[0-9a-f]+$/);
const ResponseUrl = z.url({ protocol: /^https$/, hostname: /^hooks\.slack\.com$/ });
const Ts = z.string().regex(/^\d{10}\.\d{6}$/);
const Domain = z.string().regex(/^[a-z0-9-]{1,63}$/);

const Command = z.object({ team_id: Id, user_id: Id, command: z.string(), text: z.string().max(4000), trigger_id: TriggerId, response_url: ResponseUrl });

const Shortcut = z.object({
  type: z.literal("message_action"),
  callback_id: z.string(),
  team: z.object({ id: Id, domain: Domain }),
  user: z.object({ id: Id }),
  channel: z.object({ id: Id }),
  message: z.object({ ts: Ts, text: z.string().default("") }),
  trigger_id: TriggerId,
  response_url: ResponseUrl,
});

const StateValue = z.object({ value: z.string().nullish(), selected_option: z.object({ value: z.string() }).nullish() });
const BlockActions = z.object({
  type: z.literal("block_actions"),
  team: z.object({ id: Id }),
  user: z.object({ id: Id }),
  trigger_id: TriggerId,
  response_url: ResponseUrl,
  actions: z.array(z.object({ action_id: z.string(), block_id: z.string().optional(), value: z.string().nullish() })).min(1),
  state: z.object({ values: z.record(z.string(), z.record(z.string(), StateValue)) }).optional(),
});

const Kind = z.object({ type: z.string() });

export function parseSlackCommand(body: string): SlackRequest {
  const form = new URLSearchParams(body);
  const parsed = Command.safeParse(Object.fromEntries(form));
  if (!parsed.success) return { kind: "ignore", why: "malformed" };
  const c = parsed.data;
  if (c.command !== SLACK_COMMAND) return { kind: "ignore", why: "other_command" };
  return { kind: "command", who: { team: c.team_id, user: c.user_id }, triggerId: c.trigger_id, responseUrl: c.response_url, text: c.text };
}

export function parseSlackInteraction(body: string): SlackRequest {
  let payload: unknown;
  try {
    payload = JSON.parse(new URLSearchParams(body).get("payload") ?? "");
  } catch {
    return { kind: "ignore", why: "malformed" };
  }
  const kind = Kind.safeParse(payload);
  if (!kind.success) return { kind: "ignore", why: "malformed" };
  if (kind.data.type === "message_action") return shortcutOf(payload);
  if (kind.data.type === "block_actions") return blockActionOf(payload);
  return { kind: "ignore", why: "other_interaction" };
}

function shortcutOf(payload: unknown): SlackRequest {
  const parsed = Shortcut.safeParse(payload);
  if (!parsed.success) return { kind: "ignore", why: "malformed" };
  const s = parsed.data;
  if (s.callback_id !== SLACK_SHORTCUT) return { kind: "ignore", why: "other_interaction" };
  const message = { channel: s.channel.id, ts: s.message.ts, text: s.message.text };
  return {
    kind: "shortcut",
    who: { team: s.team.id, user: s.user.id },
    triggerId: s.trigger_id,
    responseUrl: s.response_url,
    message,
    permalink: messagePermalink(s.team.domain, message.channel, message.ts),
  };
}

function blockActionOf(payload: unknown): SlackRequest {
  const parsed = BlockActions.safeParse(payload);
  if (!parsed.success) return { kind: "ignore", why: "malformed" };
  const a = parsed.data;
  const [action] = a.actions;
  const who = { team: a.team.id, user: a.user.id };
  const inbox = action && parseInboxActionId(action.action_id);
  if (action && inbox) {
    const rowId = action.block_id?.split(":")[0] ?? "";
    if (!ROW_ID.test(rowId)) return { kind: "ignore", why: "malformed" };
    const typed = inbox.option === null ? (action.value ?? "") : null;
    return { kind: "act", who, triggerId: a.trigger_id, responseUrl: a.response_url, rowId, press: { action: inbox.action, option: inbox.option, text: typed } };
  }
  if (action?.action_id !== SLACK_ACTIONS.file) return { kind: "ignore", why: "other_interaction" };
  if (!action.value || !FILING_ID.test(action.value)) return { kind: "ignore", why: "malformed" };
  const values = a.state?.values ?? {};
  return {
    kind: "file",
    who: { team: a.team.id, user: a.user.id },
    triggerId: a.trigger_id,
    responseUrl: a.response_url,
    externalId: action.value,
    task: values[COMPOSER_BLOCKS.task]?.[COMPOSER_BLOCKS.task]?.value ?? "",
    repo: values[COMPOSER_BLOCKS.repo]?.[COMPOSER_BLOCKS.repo]?.selected_option?.value ?? null,
  };
}

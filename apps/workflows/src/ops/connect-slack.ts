import { type Db, type SealingKeys, setSourceState, sourceConfig, sourceOutbound, updateSourceConfig } from "@factory/db";
import { SlackApiError, type SlackFetch, slackApi } from "@factory/sources/slack-api";
import { z } from "zod";

export const ConnectSlackInput = z.strictObject({ savedAt: z.iso.datetime() });
export type ConnectSlackInput = z.infer<typeof ConnectSlackInput>;

export interface ConnectSlackDeps {
  db: Db;
  keys: SealingKeys;
  fetch?: SlackFetch;
}

export type ConnectSlackResult = { kind: "connected"; teamId: string } | { kind: "failed"; reason: string } | { kind: "superseded" };

const REASONS: Record<string, string> = {
  invalid_auth: "Slack refused the bot token. Paste the Bot User OAuth Token, which starts with xoxb-, from the app's OAuth & Permissions page.",
  not_authed: "Slack received no bot token. Paste the Bot User OAuth Token again.",
  account_inactive: "The bot token belongs to an app that was uninstalled or deleted. Install the app again and paste its new token.",
  token_revoked: "The bot token was revoked. Install the app again and paste its new token.",
};

export async function connectSlack(deps: ConnectSlackDeps, input: ConnectSlackInput): Promise<ConnectSlackResult> {
  const saved = await sourceConfig(deps.db, "slack");
  if (!saved || saved.updatedAt.toISOString() !== input.savedAt) return { kind: "superseded" };
  const outbound = await sourceOutbound(deps.db, deps.keys, "slack");
  if (!outbound) return { kind: "superseded" };
  let who: Awaited<ReturnType<ReturnType<typeof slackApi>["authTest"]>>;
  try {
    who = await slackApi({ token: outbound.botToken, ...(deps.fetch ? { fetch: deps.fetch } : {}) }).authTest();
  } catch (error) {
    if (!(error instanceof SlackApiError)) throw error;
    const reason = REASONS[error.code] ?? `Slack answered ${error.code} when the factory checked the bot token.`;
    await setSourceState(deps.db, "slack", "failed", reason);
    return { kind: "failed", reason };
  }
  await updateSourceConfig(deps.db, "slack", { teamId: who.teamId, teamName: who.teamName, botUserId: who.botUserId });
  await setSourceState(deps.db, "slack", "connected");
  return { kind: "connected", teamId: who.teamId };
}

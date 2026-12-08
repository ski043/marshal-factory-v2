import { type Db, retryStuckSlackMessages, type SealingKeys, setSourceState, sourceOutbound, updateSourceConfig } from "@factory/db";
import { SlackApiError, type SlackFetch, slackApi, tokenProblem } from "@factory/sources/slack-api";
import { z } from "zod";

export const ConnectSlackInput = z.strictObject({ savedAt: z.iso.datetime() });
export type ConnectSlackInput = z.infer<typeof ConnectSlackInput>;

export interface ConnectSlackDeps {
  db: Db;
  keys: SealingKeys;
  fetch?: SlackFetch;
  clock?: () => Date;
}

export type ConnectSlackResult = { kind: "connected"; teamId: string } | { kind: "failed"; reason: string } | { kind: "superseded" };

/** Checks the token saved now, so a run for an older save or a retry converges on the current one, and writes only while that token is still saved. */
export async function connectSlack(deps: ConnectSlackDeps, _input: ConnectSlackInput): Promise<ConnectSlackResult> {
  const token = (await sourceOutbound(deps.db, deps.keys, "slack"))?.botToken;
  if (!token) return { kind: "superseded" };
  const stillSaved = async () => (await sourceOutbound(deps.db, deps.keys, "slack"))?.botToken === token;
  let who: Awaited<ReturnType<ReturnType<typeof slackApi>["authTest"]>>;
  try {
    who = await slackApi({ token, ...(deps.fetch ? { fetch: deps.fetch } : {}) }).authTest();
  } catch (error) {
    if (!(error instanceof SlackApiError)) throw error;
    const reason = tokenProblem(error.code) ?? `Slack answered ${error.code} when the factory checked the bot token.`;
    if (!(await stillSaved())) return { kind: "superseded" };
    await setSourceState(deps.db, "slack", "failed", reason);
    return { kind: "failed", reason };
  }
  if (!(await stillSaved())) return { kind: "superseded" };
  const now = (deps.clock ?? (() => new Date()))();
  const config = await updateSourceConfig(deps.db, "slack", { teamId: who.teamId, teamName: who.teamName, botUserId: who.botUserId });
  if (config.notifyFrom === null) await updateSourceConfig(deps.db, "slack", { notifyFrom: now.toISOString() }, (current) => current.notifyFrom === null);
  await retryStuckSlackMessages(deps.db);
  await setSourceState(deps.db, "slack", "connected");
  return { kind: "connected", teamId: who.teamId };
}

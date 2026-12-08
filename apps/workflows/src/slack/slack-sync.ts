import { boardCard, type InboxItem, inboxOf, planSlack, SLACK_SYNC, type SlackMessageRow, type SlackNotice, type SlackOp } from "@factory/core";
import {
  claimSlackMessage,
  type Db,
  editSlackMessage,
  identitiesOf,
  listBoard,
  loadBoardRow,
  openSlackMessage,
  ownerPrincipal,
  resolveSlackMessage,
  type SealingKeys,
  slackMessageRows,
  sourceConfig,
  sourceOutbound,
} from "@factory/db";
import { NOTICE_EVENT, type NoticeFacts, renderNotice, renderResolved, resolutionOf, type SlackMessage, slackNoticeOf, slackRowId } from "@factory/sources";
import { type SlackApi, SlackApiError, type SlackFetch, slackApi, SlackRateLimited } from "@factory/sources/slack-api";
import { z } from "zod";

export const SlackSyncInput = z.strictObject({ at: z.iso.datetime({ offset: true }) });
export type SlackSyncInput = z.infer<typeof SlackSyncInput>;

export interface SlackSyncDeps {
  db: Db;
  keys: SealingKeys;
  baseUrl: string;
  clock: () => Date;
  runId: string;
  fetch?: SlackFetch;
  log: (msg: string, fields?: Record<string, unknown>) => void;
}

export interface SlackPlan {
  items: InboxItem[];
  notices: SlackNotice[];
  ops: SlackOp[];
}

export async function slackPlan(db: Db, now: Date): Promise<SlackPlan> {
  if ((await sourceConfig(db, "slack"))?.state !== "connected") return { items: [], notices: [], ops: [] };
  const items = inboxOf((await listBoard(db, undefined, now)).map((row) => boardCard(row, now)), now);
  const notices = items.flatMap((item) => slackNoticeOf(item) ?? []);
  const rows = await slackMessageRows(db, notices.map((notice) => notice.key));
  return { items, notices, ops: planSlack(notices, rows, now) };
}

export type SlackSyncResult = { kind: "not_connected" } | { kind: "synced"; done: number; skipped: number; failed: number; paused: boolean };

const RECOVERY_MARGIN_S = 60;

export async function slackSync(deps: SlackSyncDeps, _input: SlackSyncInput): Promise<SlackSyncResult> {
  const connection = await sourceConfig(deps.db, "slack");
  const outbound = await sourceOutbound(deps.db, deps.keys, "slack");
  if (connection?.state !== "connected" || !outbound) return { kind: "not_connected" };
  const api = slackApi({ token: outbound.botToken, ...(deps.fetch ? { fetch: deps.fetch } : {}) });
  const facts: NoticeFacts = { baseUrl: deps.baseUrl, secrets: [outbound.botToken] };
  const now = deps.clock();
  const { items, ops } = await slackPlan(deps.db, now);
  const notify = connection.config.notify;
  let channel: Promise<string | null> | undefined;
  const destination = () => (channel ??= notify.kind === "channel" ? Promise.resolve(notify.id) : ownerDm(deps, api));
  const result = { kind: "synced" as const, done: 0, skipped: 0, failed: 0, paused: false };
  for (const op of ops.slice(0, SLACK_SYNC.opsPerRun)) {
    try {
      const done =
        op.op === "post" ? await post(deps, api, facts, op.notice, items, destination) : op.op === "edit" ? await edit(deps, api, facts, op.row, items) : await resolve(deps, api, facts, op.row);
      if (done) result.done++;
      else result.skipped++;
    } catch (error) {
      if (error instanceof SlackRateLimited) {
        result.paused = true;
        deps.log("slack is rate limiting; the next run continues", { until: new Date(error.until).toISOString() });
        break;
      }
      result.failed++;
      deps.log("a slack message did not sync", { op: op.op, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return result;
}

async function ownerDm(deps: SlackSyncDeps, api: SlackApi): Promise<string | null> {
  const owner = await ownerPrincipal(deps.db);
  const linked = owner && (await identitiesOf(deps.db, owner.id)).find((link) => link.provider === "slack");
  if (!linked) {
    deps.log("notifications go to the owner's DM, but the owner has not linked a Slack account on /account", {});
    return null;
  }
  const opened = z.object({ channel: z.object({ id: z.string().min(1) }) }).parse(await api.call("conversations.open", { users: linked.externalId }));
  return opened.channel.id;
}

const messageParams = (message: SlackMessage) => ({ text: message.text, blocks: JSON.stringify(message.blocks), unfurl_links: "false", unfurl_media: "false" });

const History = z.object({ messages: z.array(z.object({ ts: z.string(), metadata: z.object({ event_type: z.string(), event_payload: z.record(z.string(), z.unknown()) }).optional() })) });

async function findPosted(api: SlackApi, channel: string, rowId: string, since: Date): Promise<string | null> {
  const oldest = String(Math.floor(since.getTime() / 1000) - RECOVERY_MARGIN_S);
  const { messages } = History.parse(await api.call("conversations.history", { channel, oldest, limit: "200", include_all_metadata: "true" }));
  return messages.find((m) => m.metadata?.event_type === NOTICE_EVENT && m.metadata.event_payload.row === rowId)?.ts ?? null;
}

async function post(deps: SlackSyncDeps, api: SlackApi, facts: NoticeFacts, notice: SlackNotice, items: InboxItem[], destination: () => Promise<string | null>): Promise<boolean> {
  const item = items.find((i) => i.key === notice.key);
  const to = await destination();
  if (!item || !to) return false;
  const id = slackRowId(notice.key);
  const claim = await claimSlackMessage(deps.db, { id, itemKey: notice.key, kind: notice.kind, job: notice.job, channel: to, fingerprint: notice.fingerprint }, deps.runId, deps.clock(), SLACK_SYNC.leaseMs);
  if (claim.kind === "held") return false;
  const message = renderNotice(item, facts);
  const found = claim.kind === "reclaimed" ? await findPosted(api, claim.channel, id, claim.since) : null;
  let ts = found;
  if (found) await api.call("chat.update", { channel: claim.channel, ts: found, ...messageParams(message) });
  else {
    const metadata = JSON.stringify({ event_type: NOTICE_EVENT, event_payload: { row: id, item: notice.key } });
    ts = z.object({ ts: z.string() }).parse(await api.call("chat.postMessage", { channel: claim.channel, ...messageParams(message), metadata })).ts;
  }
  await openSlackMessage(deps.db, id, ts as string, notice.fingerprint, deps.clock());
  return true;
}

async function edit(deps: SlackSyncDeps, api: SlackApi, facts: NoticeFacts, row: SlackMessageRow & { ts: string }, items: InboxItem[]): Promise<boolean> {
  const item = items.find((i) => i.key === row.itemKey);
  const notice = item && slackNoticeOf(item);
  if (!item || !notice) return false;
  await api.call("chat.update", { channel: row.channel, ts: row.ts, ...messageParams(renderNotice(item, facts)) });
  await editSlackMessage(deps.db, row.id, notice.fingerprint, deps.clock());
  return true;
}

const GONE = new Set(["message_not_found", "channel_not_found", "cant_update_message", "is_archived"]);

async function resolve(deps: SlackSyncDeps, api: SlackApi, facts: NoticeFacts, row: SlackMessageRow): Promise<boolean> {
  const now = deps.clock();
  const found = await loadBoardRow(deps.db, row.job);
  const card = found && boardCard(found, now);
  const resolution = resolutionOf(row.kind, row.itemKey, card);
  const ts = row.ts ?? (await findPosted(api, row.channel, row.id, row.claimedAt));
  if (ts) {
    try {
      await api.call("chat.update", { channel: row.channel, ts, ...messageParams(renderResolved(row, card, resolution, facts)) });
    } catch (error) {
      if (!(error instanceof SlackApiError && GONE.has(error.code))) throw error;
    }
  }
  await resolveSlackMessage(deps.db, row.id, resolution, now, ts);
  return true;
}

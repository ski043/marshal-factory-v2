import { boardCard, type InboxItem, inboxOf, itemKeyParts, planSlack, SLACK_SYNC, type SlackMessageRow, type SlackNotice, type SlackOp } from "@factory/core";
import {
  claimSlackMessage,
  type Db,
  editSlackMessage,
  failSlackMessage,
  listBoard,
  loadBoardRow,
  openSlackMessage,
  questionAnswered,
  reopenSlackMessage,
  resolveSlackMessage,
  type SealingKeys,
  setSourceState,
  type SlackDestination,
  slackDestination,
  slackMessageById,
  slackMessageRows,
  sourceConfig,
  sourceOutbound,
  updateSourceConfig,
} from "@factory/db";
import { NOTICE_EVENT, type NoticeFacts, renderNotice, renderResolved, resolutionOf, type SlackMessage, slackNoticeOf, slackRowId } from "@factory/sources";
import { type SlackApi, SlackApiError, type SlackFetch, slackApi, SlackRateLimited, tokenProblem } from "@factory/sources/slack-api";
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
  destination: SlackDestination | null;
}

const NOTHING: SlackPlan = { items: [], notices: [], ops: [], destination: null };

/** Reads only the database, so reconcile can ask it every minute. A destination that cannot take a message plans nothing. */
export async function slackPlan(db: Db, now: Date): Promise<SlackPlan> {
  const connection = await sourceConfig(db, "slack");
  if (connection?.state !== "connected" || !connection.config.notifyFrom) return NOTHING;
  const destination = await slackDestination(db, connection.config);
  if (destination.kind === "blocked") return { ...NOTHING, destination };
  const items = inboxOf((await listBoard(db, undefined, now)).map((row) => boardCard(row, now)), now);
  const notices = items.flatMap((item) => slackNoticeOf(item) ?? []);
  const rows = await slackMessageRows(db, notices.map((notice) => notice.key));
  return { items, notices, ops: planSlack(notices, rows, now, new Date(connection.config.notifyFrom)), destination };
}

export type SlackStop = "rate_limited" | "token" | "destination";
export type SlackSyncResult = { kind: "not_connected" } | { kind: "blocked"; why: string } | { kind: "synced"; done: number; skipped: number; failed: number; stopped: SlackStop | null };

const RECOVERY_MARGIN_S = 60;
const GONE = new Set(["message_not_found", "cant_update_message"]);
const NOT_REACHABLE = new Set(["channel_not_found", "not_in_channel", "is_archived"]);

/** The destination channel refused the app. Only the owner can fix it, so syncing stops until the destination is saved again. */
class DestinationProblem extends Error {
  constructor(
    readonly channel: string,
    code: string,
  ) {
    super(`The app cannot post notifications in ${channel}: Slack answered ${code}. Invite the app to the channel with /invite, or pick another channel, then save the destination again.`);
  }
}

export async function slackSync(deps: SlackSyncDeps, _input: SlackSyncInput): Promise<SlackSyncResult> {
  const outbound = await sourceOutbound(deps.db, deps.keys, "slack");
  const { ops, destination } = await slackPlan(deps.db, deps.clock());
  if (!outbound || !destination) return { kind: "not_connected" };
  if (destination.kind === "blocked") return { kind: "blocked", why: destination.why };
  const sync = slackRun(deps, slackApi({ token: outbound.botToken, ...(deps.fetch ? { fetch: deps.fetch } : {}) }), destination);
  const result = { kind: "synced" as const, done: 0, skipped: 0, failed: 0, stopped: null as SlackStop | null };
  for (const op of ops.slice(0, SLACK_SYNC.opsPerRun)) {
    try {
      if (await sync.run(op)) result.done++;
      else result.skipped++;
    } catch (error) {
      result.stopped = await stopFor(deps, error);
      if (result.stopped) break;
      result.failed++;
      const message = error instanceof Error ? error.message : String(error);
      deps.log("a slack message did not sync", { op: op.op, error: message });
      await failSlackMessage(deps.db, op.op === "post" ? slackRowId(op.notice.key) : op.row.id, message, deps.clock());
    }
  }
  return result;
}

async function stopFor(deps: SlackSyncDeps, error: unknown): Promise<SlackStop | null> {
  if (error instanceof SlackRateLimited) {
    deps.log("slack is rate limiting; the next run continues", { until: new Date(error.until).toISOString() });
    return "rate_limited";
  }
  const dead = error instanceof SlackApiError ? tokenProblem(error.code) : null;
  if (dead) {
    deps.log("slack refused the bot token; the connection is failed until the owner saves a new one", {});
    await setSourceState(deps.db, "slack", "failed", dead);
    return "token";
  }
  if (error instanceof DestinationProblem) {
    deps.log("the notification channel refused the app", { channel: error.channel });
    await updateSourceConfig(deps.db, "slack", { notifyProblem: error.message }, (config) => config.notify.kind === "channel" && config.notify.id === error.channel && config.notifyProblem === null);
    return "destination";
  }
  return null;
}

const messageParams = (message: SlackMessage) => ({ text: message.text, blocks: JSON.stringify(message.blocks), parse: "none", link_names: "false", unfurl_links: "false", unfurl_media: "false" });

const History = z.object({
  messages: z.array(z.object({ ts: z.string(), metadata: z.object({ event_type: z.string(), event_payload: z.record(z.string(), z.unknown()) }).optional() })),
  has_more: z.boolean().optional(),
  response_metadata: z.object({ next_cursor: z.string().optional() }).optional(),
});

function slackRun(deps: SlackSyncDeps, api: SlackApi, destination: Exclude<SlackDestination, { kind: "blocked" }>) {
  const facts: NoticeFacts = { baseUrl: deps.baseUrl };
  const notifyChannel = destination.kind === "channel" ? destination.channel : null;
  let dm: Promise<string> | undefined;
  const joined = new Map<string, Promise<void>>();

  const target = (): Promise<string> =>
    destination.kind === "channel"
      ? Promise.resolve(destination.channel)
      : (dm ??= api.call("conversations.open", { users: destination.user }).then((body) => z.object({ channel: z.object({ id: z.string().min(1) }) }).parse(body).channel.id));

  async function call(channel: string, method: string, params: Record<string, string>): Promise<Record<string, unknown>> {
    try {
      return await api.call(method, { channel, ...params });
    } catch (error) {
      if (error instanceof SlackApiError && channel === notifyChannel && NOT_REACHABLE.has(error.code)) throw new DestinationProblem(channel, error.code);
      throw error;
    }
  }

  /** chat:write.public posts to a public channel the app is not in, but reading its history needs membership, so the app joins first. A private channel refuses the join and must have invited the app. */
  const join = (channel: string): Promise<void> => {
    if (channel.startsWith("D")) return Promise.resolve();
    let joining = joined.get(channel);
    if (!joining) {
      joining = call(channel, "conversations.join", {}).then(
        () => undefined,
        (error: unknown) => {
          if (!(error instanceof SlackApiError && error.code === "method_not_supported_for_channel_type")) throw error;
        },
      );
      joined.set(channel, joining);
    }
    return joining;
  };

  async function findPosted(channel: string, rowId: string, since: Date): Promise<string | null> {
    await join(channel);
    const oldest = String(Math.floor(since.getTime() / 1000) - RECOVERY_MARGIN_S);
    let cursor: string | undefined;
    do {
      const page = History.parse(await call(channel, "conversations.history", { oldest, limit: "200", include_all_metadata: "true", ...(cursor ? { cursor } : {}) }));
      const hit = page.messages.find((m) => m.metadata?.event_type === NOTICE_EVENT && m.metadata.event_payload.row === rowId);
      if (hit) return hit.ts;
      cursor = page.has_more ? page.response_metadata?.next_cursor || undefined : undefined;
    } while (cursor);
    return null;
  }

  async function postNew(channel: string, rowId: string, notice: SlackNotice, message: SlackMessage): Promise<string> {
    await join(channel);
    const metadata = JSON.stringify({ event_type: NOTICE_EVENT, event_payload: { row: rowId, item: notice.key } });
    return z.object({ ts: z.string() }).parse(await call(channel, "chat.postMessage", { ...messageParams(message), metadata })).ts;
  }

  /** Brings the message at `ts` up to date, or posts it again if someone deleted it. */
  async function deliver(channel: string, rowId: string, ts: string, notice: SlackNotice, message: SlackMessage): Promise<string> {
    try {
      await call(channel, "chat.update", { ts, ...messageParams(message) });
      return ts;
    } catch (error) {
      if (!(error instanceof SlackApiError && GONE.has(error.code))) throw error;
      return postNew(channel, rowId, notice, message);
    }
  }

  /** Stores the message as open, unless another run reclaimed the row meanwhile. Then a message this run posted on its own is deleted, so the item keeps one. */
  async function settle(rowId: string, channel: string, ts: string, fingerprint: string, postedNow: boolean): Promise<boolean> {
    if (await openSlackMessage(deps.db, rowId, deps.runId, ts, fingerprint, deps.clock())) return true;
    const row = await slackMessageById(deps.db, rowId);
    const duplicate = postedNow && row?.state !== "posting" && row?.ts !== ts;
    deps.log("another run claimed the slack message first", { row: rowId, deleted: duplicate });
    if (duplicate) await call(channel, "chat.delete", { ts });
    return false;
  }

  async function post(notice: SlackNotice): Promise<boolean> {
    const id = slackRowId(notice.key);
    const claim = await claimSlackMessage(
      deps.db,
      { id, itemKey: notice.key, kind: notice.kind, job: notice.item.card.id, channel: await target(), fingerprint: notice.fingerprint },
      deps.runId,
      deps.clock(),
      SLACK_SYNC.leaseMs,
    );
    if (claim.kind === "held") return false;
    const message = renderNotice(notice.item, facts);
    const found = claim.kind === "reclaimed" ? await findPosted(claim.channel, id, claim.since) : null;
    const ts = found ? await deliver(claim.channel, id, found, notice, message) : await postNew(claim.channel, id, notice, message);
    return settle(id, claim.channel, ts, notice.fingerprint, ts !== found);
  }

  async function edit(row: SlackMessageRow & { ts: string }, notice: SlackNotice): Promise<boolean> {
    const now = await slackMessageById(deps.db, row.id);
    if (now?.state !== "open" || now.ts !== row.ts || now.fingerprint !== row.fingerprint) return false;
    const ts = await deliver(row.channel, row.id, row.ts, notice, renderNotice(notice.item, facts));
    await editSlackMessage(deps.db, row.id, ts, notice.fingerprint, deps.clock());
    return true;
  }

  async function reopen(row: SlackMessageRow, notice: SlackNotice): Promise<boolean> {
    if (!(await reopenSlackMessage(deps.db, row.id, deps.runId, deps.clock()))) return false;
    const message = renderNotice(notice.item, facts);
    const ts = row.ts ? await deliver(row.channel, row.id, row.ts, notice, message) : await postNew(row.channel, row.id, notice, message);
    return settle(row.id, row.channel, ts, notice.fingerprint, ts !== row.ts);
  }

  async function resolve(row: SlackMessageRow): Promise<boolean> {
    const now = deps.clock();
    const found = await loadBoardRow(deps.db, row.job);
    const card = found && boardCard(found, now);
    const question = row.kind === "question" ? itemKeyParts(row.itemKey)?.instance : undefined;
    const answered = question !== undefined && (await questionAnswered(deps.db, row.job, question));
    const resolution = resolutionOf(row.kind, row.itemKey, { card, answered });
    const ts = row.ts ?? (await findPosted(row.channel, row.id, row.firstClaimedAt));
    if (ts) {
      try {
        await call(row.channel, "chat.update", { ts, ...messageParams(renderResolved(row, card, resolution, facts)) });
      } catch (error) {
        if (!(error instanceof SlackApiError && GONE.has(error.code))) throw error;
      }
    }
    await resolveSlackMessage(deps.db, row.id, resolution, now, ts);
    return true;
  }

  return {
    run(op: SlackOp): Promise<boolean> {
      switch (op.op) {
        case "post":
          return post(op.notice);
        case "edit":
          return edit(op.row, op.notice);
        case "reopen":
          return reopen(op.row, op.notice);
        case "resolve":
          return resolve(op.row);
      }
    },
  };
}

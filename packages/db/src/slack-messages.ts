import { type ItemKey, type JobId, SLACK_SYNC, type SlackKind, type SlackMessageRow } from "@factory/core";
import { and, desc, eq, gt, gte, inArray, isNotNull, lt, ne, or, sql } from "drizzle-orm";
import { ownerPrincipal } from "./actors";
import { identitiesOf } from "./identity-links";
import type { Queryable } from "./pool";
import { slackMessages } from "./schema";
import type { SourceConfig } from "./source-connections";

const t = slackMessages;
const ROW = {
  id: t.id,
  itemKey: t.itemKey,
  kind: t.kind,
  job: t.job,
  channel: t.channel,
  ts: t.ts,
  state: t.state,
  fingerprint: t.fingerprint,
  firstClaimedAt: t.firstClaimedAt,
  claimedAt: t.claimedAt,
  failures: t.failures,
};

export async function slackMessageRows(db: Queryable, keys: readonly ItemKey[]): Promise<SlackMessageRow[]> {
  return db
    .select(ROW)
    .from(t)
    .where(keys.length > 0 ? or(ne(t.state, "resolved"), inArray(t.itemKey, [...keys])) : ne(t.state, "resolved"));
}

export async function slackMessageById(db: Queryable, id: string): Promise<(SlackMessageRow & { resolution: string | null; pending: string | null }) | null> {
  const [row] = await db
    .select({ ...ROW, resolution: t.resolution, pending: t.pending })
    .from(t)
    .where(eq(t.id, id));
  return row ?? null;
}

export interface SlackClaimRequest {
  id: string;
  itemKey: ItemKey;
  kind: SlackKind;
  job: JobId;
  channel: string;
  fingerprint: string;
}

export type SlackClaim = { kind: "fresh"; channel: string } | { kind: "reclaimed"; channel: string; firstClaimedAt: Date } | { kind: "held" };

export async function claimSlackMessage(db: Queryable, request: SlackClaimRequest, by: string, now: Date, leaseMs: number): Promise<SlackClaim> {
  const inserted = await db
    .insert(t)
    .values({ ...request, state: "posting", firstClaimedAt: now, claimedAt: now, claimedBy: by, updatedAt: now })
    .onConflictDoNothing()
    .returning({ channel: t.channel });
  if (inserted[0]) return { kind: "fresh", channel: inserted[0].channel };
  const [row] = await db
    .update(t)
    .set({ claimedAt: now, claimedBy: by, updatedAt: now })
    .where(and(eq(t.itemKey, request.itemKey), eq(t.state, "posting"), lt(t.claimedAt, new Date(now.getTime() - leaseMs))))
    .returning({ channel: t.channel, firstClaimedAt: t.firstClaimedAt });
  return row ? { kind: "reclaimed", channel: row.channel, firstClaimedAt: row.firstClaimedAt } : { kind: "held" };
}

export async function reopenSlackMessage(db: Queryable, id: string, by: string, now: Date): Promise<boolean> {
  const reopened = await db
    .update(t)
    .set({ state: "posting", resolution: null, pending: null, claimedAt: now, claimedBy: by, updatedAt: now })
    .where(and(eq(t.id, id), eq(t.state, "resolved")))
    .returning({ id: t.id });
  return reopened.length > 0;
}

export async function openSlackMessage(db: Queryable, id: string, by: string, ts: string, fingerprint: string, now: Date): Promise<boolean> {
  const opened = await db
    .update(t)
    .set({ ts, fingerprint, state: "open", failures: 0, lastError: null, updatedAt: now })
    .where(and(eq(t.id, id), eq(t.state, "posting"), eq(t.claimedBy, by)))
    .returning({ id: t.id });
  return opened.length > 0;
}

export async function editSlackMessage(db: Queryable, id: string, ts: string, fingerprint: string, now: Date): Promise<void> {
  await db
    .update(t)
    .set({ ts, fingerprint, failures: 0, lastError: null, updatedAt: now })
    .where(and(eq(t.id, id), eq(t.state, "open")));
}

export async function resolveSlackMessage(db: Queryable, id: string, resolution: string, now: Date, ts: string | null = null): Promise<void> {
  await db
    .update(t)
    .set({ state: "resolved", resolution, pending: null, failures: 0, lastError: null, updatedAt: now, ...(ts ? { ts } : {}) })
    .where(and(eq(t.id, id), ne(t.state, "resolved")));
}

/** Records a press from Slack on an open message, so a sync that edits it keeps the pending line instead of the controls. False once the message resolved. */
export async function pressSlackMessage(db: Queryable, id: string, pending: string, now: Date): Promise<boolean> {
  const pressed = await db
    .update(t)
    .set({ pending, updatedAt: now })
    .where(and(eq(t.id, id), eq(t.state, "open")))
    .returning({ id: t.id });
  return pressed.length > 0;
}

export async function failSlackMessage(db: Queryable, id: string, error: string, now: Date): Promise<void> {
  await db
    .update(t)
    .set({ failures: sql`${t.failures} + 1`, lastError: error, updatedAt: now })
    .where(eq(t.id, id));
}

export async function retryStuckSlackMessages(db: Queryable): Promise<number> {
  const retried = await db.update(t).set({ failures: 0 }).where(gt(t.failures, 0)).returning({ id: t.id });
  return retried.length;
}

export interface SlackDeliveryHealth {
  stuck: number;
  lastError: { error: string; at: Date } | null;
}

export async function slackDeliveryHealth(db: Queryable): Promise<SlackDeliveryHealth> {
  const [[stuck], [last]] = await Promise.all([
    db
      .select({ n: sql<number>`count(*)::int` })
      .from(t)
      .where(and(ne(t.state, "resolved"), gte(t.failures, SLACK_SYNC.maxFailures))),
    db
      .select({ error: t.lastError, at: t.updatedAt })
      .from(t)
      .where(and(isNotNull(t.lastError), gt(t.failures, 0)))
      .orderBy(desc(t.updatedAt))
      .limit(1),
  ]);
  return { stuck: stuck?.n ?? 0, lastError: last?.error ? { error: last.error, at: last.at } : null };
}

export type SlackDestination = { kind: "channel"; channel: string } | { kind: "owner_dm"; user: string } | { kind: "blocked"; why: string };

export async function slackDestination(db: Queryable, config: SourceConfig["slack"]): Promise<SlackDestination> {
  if (config.notifyProblem) return { kind: "blocked", why: config.notifyProblem };
  if (config.notify.kind === "channel") return { kind: "channel", channel: config.notify.id };
  const owner = await ownerPrincipal(db);
  const link = owner && (await identitiesOf(db, owner.id)).find((l) => l.provider === "slack" && l.workspaceId === config.teamId);
  if (!link) return { kind: "blocked", why: "Notifications go to the owner's DM, but the owner has not linked a Slack account in this workspace. The owner opens Account and clicks Connect Slack." };
  return { kind: "owner_dm", user: link.externalId };
}

import type { ItemKey, JobId, SlackKind, SlackMessageRow } from "@factory/core";
import { and, eq, inArray, ne, or, sql } from "drizzle-orm";
import type { Queryable } from "./pool";
import { slackMessages } from "./schema";

const t = slackMessages;
const ROW = { id: t.id, itemKey: t.itemKey, kind: t.kind, job: t.job, channel: t.channel, ts: t.ts, state: t.state, fingerprint: t.fingerprint, claimedAt: t.claimedAt };

export async function slackMessageRows(db: Queryable, keys: readonly ItemKey[]): Promise<SlackMessageRow[]> {
  return db
    .select(ROW)
    .from(t)
    .where(keys.length > 0 ? or(ne(t.state, "resolved"), inArray(t.itemKey, [...keys])) : ne(t.state, "resolved"));
}

export async function slackMessageById(db: Queryable, id: string): Promise<(SlackMessageRow & { resolution: string | null }) | null> {
  const [row] = await db
    .select({ ...ROW, resolution: t.resolution })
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

export type SlackClaim = { kind: "fresh"; channel: string } | { kind: "reclaimed"; channel: string; since: Date } | { kind: "held" };

export async function claimSlackMessage(db: Queryable, request: SlackClaimRequest, by: string, now: Date, leaseMs: number): Promise<SlackClaim> {
  const inserted = await db
    .insert(t)
    .values({ ...request, state: "posting", claimedAt: now, claimedBy: by, updatedAt: now })
    .onConflictDoNothing()
    .returning({ channel: t.channel });
  if (inserted[0]) return { kind: "fresh", channel: inserted[0].channel };
  const { rows } = await db.execute<{ channel: string; since: Date | string }>(sql`
    update slack_messages s set claimed_at = ${now}, claimed_by = ${by}, updated_at = ${now}
    from (select id, claimed_at from slack_messages where item_key = ${request.itemKey} for update) prev
    where s.id = prev.id and s.state = 'posting' and prev.claimed_at < ${new Date(now.getTime() - leaseMs)}
    returning s.channel, prev.claimed_at as since`);
  const [row] = rows;
  return row ? { kind: "reclaimed", channel: row.channel, since: new Date(row.since) } : { kind: "held" };
}

export async function openSlackMessage(db: Queryable, id: string, ts: string, fingerprint: string, now: Date): Promise<void> {
  await db
    .update(t)
    .set({ ts, fingerprint, state: "open", updatedAt: now })
    .where(and(eq(t.id, id), eq(t.state, "posting")));
}

export async function editSlackMessage(db: Queryable, id: string, fingerprint: string, now: Date): Promise<void> {
  await db
    .update(t)
    .set({ fingerprint, updatedAt: now })
    .where(and(eq(t.id, id), eq(t.state, "open")));
}

export async function resolveSlackMessage(db: Queryable, id: string, resolution: string, now: Date, ts: string | null = null): Promise<void> {
  await db
    .update(t)
    .set({ state: "resolved", resolution, updatedAt: now, ...(ts ? { ts } : {}) })
    .where(and(eq(t.id, id), ne(t.state, "resolved")));
}

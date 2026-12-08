import { type ActorId, type ConnectedSource, RepoFullName } from "@factory/core";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Queryable } from "./pool";
import { type SourceConnectionState, sourceConnections } from "./schema";
import { needsReseal, type SealingKeys, seal, unseal } from "./sealed";

const id = z.string().min(1).max(200);
const NotifyTarget = z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("owner_dm") }), z.strictObject({ kind: z.literal("channel"), id })]);

const CONFIG = {
  linear: z.strictObject({
    organizationId: id.nullable(),
    organizationName: z.string().nullable(),
    urlKey: z.string().nullable(),
    webhookId: id.nullable(),
    webhookUrl: z.url().nullable().default(null),
    defaultRepo: RepoFullName.nullable(),
    oauthClientId: id.nullable(),
  }),
  slack: z.strictObject({ teamId: id.nullable(), teamName: z.string().nullable(), botUserId: id.nullable(), oauthClientId: id.nullable(), notify: NotifyTarget }),
} as const;

const INBOUND = {
  linear: z.strictObject({ webhookSecret: z.string().nullable(), oauthClientSecret: z.string().nullable() }),
  slack: z.strictObject({ signingSecret: z.string(), oauthClientSecret: z.string().nullable() }),
} as const;

const OUTBOUND = {
  linear: z.strictObject({ apiKey: z.string() }),
  slack: z.strictObject({ botToken: z.string() }),
} as const;

export type SourceConfig = { [S in ConnectedSource]: z.infer<(typeof CONFIG)[S]> };
/** What verifies a delivery and exchanges a link code. The web app may read it. */
export type SourceInbound = { [S in ConnectedSource]: z.infer<(typeof INBOUND)[S]> };
/** What writes to the team's tools. Only Workflow tasks read it; lint bans `sourceOutbound` from apps/web. */
export type SourceOutbound = { [S in ConnectedSource]: z.infer<(typeof OUTBOUND)[S]> };

const purpose = (source: ConnectedSource, column: "inbound" | "outbound") => `source_connections.${source}.${column}`;

export interface SourceConnectionInput<S extends ConnectedSource> {
  config: z.input<(typeof CONFIG)[S]>;
  inbound: SourceInbound[S];
  outbound: SourceOutbound[S];
  state: SourceConnectionState;
}

const WORKSPACE: { [S in ConnectedSource]: (config: SourceConfig[S]) => string | null } = {
  linear: (config) => config.organizationId,
  slack: (config) => config.teamId,
};

/** The Linear organization or Slack team the factory is connected to, or null until the connect task has read it. */
export const workspaceOf = <S extends ConnectedSource>(source: S, config: SourceConfig[S]): string | null => (WORKSPACE[source] as (config: SourceConfig[S]) => string | null)(config);

export async function saveSourceConnection<S extends ConnectedSource>(db: Queryable, keys: SealingKeys, source: S, input: SourceConnectionInput<S>, by: ActorId): Promise<{ updatedAt: Date }> {
  const config = CONFIG[source].parse(input.config);
  const inbound = INBOUND[source].parse(input.inbound);
  if ((config.oauthClientId === null) !== (inbound.oauthClientSecret === null)) throw new Error(`the ${source} OAuth client needs both its id and its secret, or neither`);
  const row = {
    config,
    inbound: seal(keys, purpose(source, "inbound"), JSON.stringify(inbound)),
    outbound: seal(keys, purpose(source, "outbound"), JSON.stringify(OUTBOUND[source].parse(input.outbound))),
    state: input.state,
    detail: null,
    updatedAt: new Date(),
    updatedBy: by,
  };
  const [saved] = await db
    .insert(sourceConnections)
    .values({ source, ...row })
    .onConflictDoUpdate({ target: sourceConnections.source, set: row })
    .returning({ updatedAt: sourceConnections.updatedAt });
  if (!saved) throw new Error(`the ${source} connection was not written`);
  return saved;
}

export interface SourceConnectionInfo<S extends ConnectedSource> {
  config: SourceConfig[S];
  state: SourceConnectionState;
  detail: string | null;
  updatedAt: Date;
}

export async function sourceConfig<S extends ConnectedSource>(db: Queryable, source: S): Promise<SourceConnectionInfo<S> | null> {
  const [row] = await db
    .select({ config: sourceConnections.config, state: sourceConnections.state, detail: sourceConnections.detail, updatedAt: sourceConnections.updatedAt })
    .from(sourceConnections)
    .where(eq(sourceConnections.source, source));
  return row ? { config: CONFIG[source].parse(row.config) as SourceConfig[S], state: row.state, detail: row.detail, updatedAt: row.updatedAt } : null;
}

export async function setSourceState(db: Queryable, source: ConnectedSource, state: SourceConnectionState, detail: string | null = null): Promise<boolean> {
  const updated = await db.update(sourceConnections).set({ state, detail, updatedAt: new Date() }).where(eq(sourceConnections.source, source)).returning({ source: sourceConnections.source });
  return updated.length > 0;
}

export type SourceConfigPatch<S extends ConnectedSource> = Partial<Omit<SourceConfig[S], "oauthClientId">>;

export async function updateSourceConfig<S extends ConnectedSource>(db: Queryable, source: S, patch: SourceConfigPatch<S>): Promise<SourceConfig[S]> {
  return db.transaction(async (tx) => {
    const [row] = await tx.select({ config: sourceConnections.config }).from(sourceConnections).where(eq(sourceConnections.source, source)).for("update");
    if (!row) throw new Error(`no ${source} connection to update`);
    const { oauthClientId } = CONFIG[source].parse(row.config);
    const config = CONFIG[source].parse({ ...(row.config as object), ...patch, oauthClientId }) as SourceConfig[S];
    await tx.update(sourceConnections).set({ config, updatedAt: new Date() }).where(eq(sourceConnections.source, source));
    return config;
  });
}

export interface SourcePatch<S extends ConnectedSource> {
  state?: SourceConnectionState;
  detail?: string | null;
  config?: SourceConfigPatch<S>;
}

const savedAtMatches = (row: { updatedAt: Date }, savedAt: Date | null) => savedAt === null || row.updatedAt.getTime() === savedAt.getTime();

export async function patchSourceConnection<S extends ConnectedSource>(db: Queryable, source: S, savedAt: Date | null, patch: SourcePatch<S>): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [row] = await tx.select({ config: sourceConnections.config, updatedAt: sourceConnections.updatedAt }).from(sourceConnections).where(eq(sourceConnections.source, source)).for("update");
    if (!row || !savedAtMatches(row, savedAt)) return false;
    const current = CONFIG[source].parse(row.config);
    const config = patch.config ? CONFIG[source].parse({ ...current, ...patch.config, oauthClientId: current.oauthClientId }) : current;
    await tx
      .update(sourceConnections)
      .set({ config, ...(patch.state && { state: patch.state }), ...(patch.detail !== undefined && { detail: patch.detail }) })
      .where(eq(sourceConnections.source, source));
    return true;
  });
}

export async function ensureLinearWebhookSecret(db: Queryable, keys: SealingKeys, savedAt: Date, fresh: string): Promise<string | null> {
  return db.transaction(async (tx) => {
    const [row] = await tx.select({ inbound: sourceConnections.inbound, updatedAt: sourceConnections.updatedAt }).from(sourceConnections).where(eq(sourceConnections.source, "linear")).for("update");
    if (!row || !savedAtMatches(row, savedAt)) return null;
    const inbound = INBOUND.linear.parse(JSON.parse(unseal(keys, purpose("linear", "inbound"), row.inbound)));
    if (inbound.webhookSecret) return inbound.webhookSecret;
    await tx
      .update(sourceConnections)
      .set({ inbound: seal(keys, purpose("linear", "inbound"), JSON.stringify({ ...inbound, webhookSecret: fresh })) })
      .where(eq(sourceConnections.source, "linear"));
    return fresh;
  });
}

export async function linearWebhookSecret(db: Queryable, keys: SealingKeys): Promise<{ secret: string | null; organizationId: string | null } | null> {
  const [row] = await db.select({ config: sourceConnections.config, inbound: sourceConnections.inbound }).from(sourceConnections).where(eq(sourceConnections.source, "linear"));
  if (!row) return null;
  const { webhookSecret } = INBOUND.linear.parse(JSON.parse(unseal(keys, purpose("linear", "inbound"), row.inbound)));
  return { secret: webhookSecret, organizationId: CONFIG.linear.parse(row.config).organizationId };
}

export async function lockSourceConnection<S extends ConnectedSource>(tx: Queryable, keys: SealingKeys, source: S): Promise<{ config: SourceConfig[S]; inbound: SourceInbound[S] } | null> {
  const [row] = await tx.select({ config: sourceConnections.config, inbound: sourceConnections.inbound }).from(sourceConnections).where(eq(sourceConnections.source, source)).for("update");
  if (!row) return null;
  return { config: CONFIG[source].parse(row.config) as SourceConfig[S], inbound: INBOUND[source].parse(JSON.parse(unseal(keys, purpose(source, "inbound"), row.inbound))) as SourceInbound[S] };
}

export async function sourceInbound<S extends ConnectedSource>(db: Queryable, keys: SealingKeys, source: S): Promise<SourceInbound[S] | null> {
  const [row] = await db.select({ inbound: sourceConnections.inbound }).from(sourceConnections).where(eq(sourceConnections.source, source));
  return row ? (INBOUND[source].parse(JSON.parse(unseal(keys, purpose(source, "inbound"), row.inbound))) as SourceInbound[S]) : null;
}

export async function sourceOutbound<S extends ConnectedSource>(db: Queryable, keys: SealingKeys, source: S): Promise<SourceOutbound[S] | null> {
  const [row] = await db.select({ outbound: sourceConnections.outbound }).from(sourceConnections).where(eq(sourceConnections.source, source));
  return row ? (OUTBOUND[source].parse(JSON.parse(unseal(keys, purpose(source, "outbound"), row.outbound))) as SourceOutbound[S]) : null;
}

export async function resealSourceConnections(db: Queryable, keys: SealingKeys): Promise<Partial<Record<ConnectedSource, "resealed" | "current">>> {
  const rows = await db.select({ source: sourceConnections.source, inbound: sourceConnections.inbound, outbound: sourceConnections.outbound }).from(sourceConnections);
  const result: Partial<Record<ConnectedSource, "resealed" | "current">> = {};
  for (const row of rows) {
    if (!needsReseal(keys, row.inbound) && !needsReseal(keys, row.outbound)) {
      result[row.source] = "current";
      continue;
    }
    const reseal = (column: "inbound" | "outbound") => seal(keys, purpose(row.source, column), unseal(keys, purpose(row.source, column), row[column]));
    const updated = await db
      .update(sourceConnections)
      .set({ inbound: reseal("inbound"), outbound: reseal("outbound") })
      .where(eq(sourceConnections.inbound, row.inbound))
      .returning({ source: sourceConnections.source });
    if (updated.length !== 1) throw new Error(`the ${row.source} connection changed while it was being re-sealed; run reseal again`);
    result[row.source] = "resealed";
  }
  return result;
}

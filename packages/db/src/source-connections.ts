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
    defaultRepo: RepoFullName.nullable(),
    oauthClientId: id.nullable(),
  }),
  slack: z.strictObject({
    teamId: id.nullable(),
    teamName: z.string().nullable(),
    botUserId: id.nullable(),
    oauthClientId: id.nullable(),
    notify: NotifyTarget,
    /** When the first connect succeeded. Items waiting before then are not notified. */
    notifyFrom: z.iso.datetime({ offset: true }).nullable().default(null),
    /** Why the destination cannot take notifications, until the owner saves a destination again. */
    notifyProblem: z.string().nullable().default(null),
  }),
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
type SourceConfigInput = { [S in ConnectedSource]: z.input<(typeof CONFIG)[S]> };
/** What verifies a delivery and exchanges a link code. The web app may read it. */
export type SourceInbound = { [S in ConnectedSource]: z.infer<(typeof INBOUND)[S]> };
/** What writes to the team's tools. Only Workflow tasks read it; lint bans `sourceOutbound` from apps/web. */
export type SourceOutbound = { [S in ConnectedSource]: z.infer<(typeof OUTBOUND)[S]> };

const purpose = (source: ConnectedSource, column: "inbound" | "outbound") => `source_connections.${source}.${column}`;

export interface SourceConnectionInput<S extends ConnectedSource> {
  config: SourceConfigInput[S];
  inbound: SourceInbound[S];
  outbound: SourceOutbound[S];
  state: SourceConnectionState;
}

const WORKSPACE: { [S in ConnectedSource]: (config: SourceConfigInput[S]) => string | null } = {
  linear: (config) => config.organizationId,
  slack: (config) => config.teamId,
};

/** The Linear organization or Slack team the factory is connected to, or null until the connect task has read it. */
export const workspaceOf = <S extends ConnectedSource>(source: S, config: SourceConfigInput[S]): string | null => (WORKSPACE[source] as (config: SourceConfigInput[S]) => string | null)(config);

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

/** `when` sees the config under the row lock; the patch applies only if it holds, so a writer cannot overwrite a change it did not see. */
export async function updateSourceConfig<S extends ConnectedSource>(db: Queryable, source: S, patch: SourceConfigPatch<S>, when: (config: SourceConfig[S]) => boolean = () => true): Promise<SourceConfig[S]> {
  return db.transaction(async (tx) => {
    const [row] = await tx.select({ config: sourceConnections.config }).from(sourceConnections).where(eq(sourceConnections.source, source)).for("update");
    if (!row) throw new Error(`no ${source} connection to update`);
    const current = CONFIG[source].parse(row.config) as SourceConfig[S];
    if (!when(current)) return current;
    const { oauthClientId } = current;
    const config = CONFIG[source].parse({ ...(row.config as object), ...patch, oauthClientId }) as SourceConfig[S];
    await tx.update(sourceConnections).set({ config, updatedAt: new Date() }).where(eq(sourceConnections.source, source));
    return config;
  });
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

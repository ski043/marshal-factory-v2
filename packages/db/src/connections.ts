import { type ActorId, apiKeyHint, type ConnectionMethod, type ProviderId } from "@factory/core";
import { asc, eq } from "drizzle-orm";
import { z } from "zod";
import type { Queryable } from "./pool";
import { connections } from "./schema";
import { needsReseal, type SealingKeys, seal, unseal } from "./sealed";

const providerBoundPurpose = (provider: ProviderId) => `connections.secret:${provider}`;

export type ConnectionCredential = { method: "api_key"; apiKey: string } | { method: "subscription"; authFile: string; signedInAt: Date };

export interface ConnectionInfo {
  provider: ProviderId;
  method: ConnectionMethod;
  hint: string;
  updatedAt: Date;
}

export type ConnectionSecret = { method: "api_key"; apiKey: string } | { method: "subscription"; authFile: string };

const Sealed = z.union([z.strictObject({ api_key: z.string() }), z.strictObject({ auth_file: z.string() })]);

const sealedJson = (credential: ConnectionCredential) => JSON.stringify(credential.method === "api_key" ? { api_key: credential.apiKey } : { auth_file: credential.authFile });

const hintOf = (credential: ConnectionCredential) =>
  credential.method === "api_key" ? apiKeyHint(credential.apiKey) : `signed in ${credential.signedInAt.toISOString().slice(0, 10)}`;

/** One row per provider: saving either method replaces whatever the provider had, since Grok prefers a stored login over a key and Codex reads both. */
export async function saveConnection(db: Queryable, keys: SealingKeys, provider: ProviderId, credential: ConnectionCredential, actor: ActorId): Promise<ConnectionInfo> {
  const row = { method: credential.method, secret: seal(keys, providerBoundPurpose(provider), sealedJson(credential)), hint: hintOf(credential), updatedAt: new Date(), updatedBy: actor };
  const [saved] = await db
    .insert(connections)
    .values({ provider, ...row })
    .onConflictDoUpdate({ target: connections.provider, set: row })
    .returning({ provider: connections.provider, method: connections.method, hint: connections.hint, updatedAt: connections.updatedAt });
  if (!saved) throw new Error(`the ${provider} connection was not written`);
  return saved;
}

export async function listConnections(db: Queryable): Promise<ConnectionInfo[]> {
  return db
    .select({ provider: connections.provider, method: connections.method, hint: connections.hint, updatedAt: connections.updatedAt })
    .from(connections)
    .orderBy(asc(connections.provider));
}

export async function deleteConnection(db: Queryable, provider: ProviderId): Promise<boolean> {
  const deleted = await db.delete(connections).where(eq(connections.provider, provider)).returning({ provider: connections.provider });
  return deleted.length === 1;
}

export async function unsealConnection(db: Queryable, keys: SealingKeys, provider: ProviderId): Promise<{ secret: ConnectionSecret; updatedAt: Date } | null> {
  const [row] = await db.select({ secret: connections.secret, updatedAt: connections.updatedAt }).from(connections).where(eq(connections.provider, provider));
  if (!row) return null;
  const opened = Sealed.parse(JSON.parse(unseal(keys, providerBoundPurpose(provider), row.secret)));
  const secret: ConnectionSecret = "api_key" in opened ? { method: "api_key", apiKey: opened.api_key } : { method: "subscription", authFile: opened.auth_file };
  return { secret, updatedAt: row.updatedAt };
}

export async function resealConnections(db: Queryable, keys: SealingKeys): Promise<Partial<Record<ProviderId, "resealed" | "current">>> {
  const rows = await db.select({ provider: connections.provider, secret: connections.secret }).from(connections);
  const result: Partial<Record<ProviderId, "resealed" | "current">> = {};
  for (const row of rows) {
    if (!needsReseal(keys, row.secret)) {
      result[row.provider] = "current";
      continue;
    }
    const purpose = providerBoundPurpose(row.provider);
    const updated = await db
      .update(connections)
      .set({ secret: seal(keys, purpose, unseal(keys, purpose, row.secret)) })
      .where(eq(connections.secret, row.secret))
      .returning({ provider: connections.provider });
    if (updated.length !== 1) throw new Error(`the ${row.provider} connection changed while it was being re-sealed; run reseal again`);
    result[row.provider] = "resealed";
  }
  return result;
}

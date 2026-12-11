import { type ActorId, apiKeyHint, type ConnectionMethod, LOGIN_TIMINGS, type LoginProviderId, type LoginState, OPEN_LOGIN_STATES, type OpenLoginState, type ProviderId, setupTokenHint } from "@factory/core";
import { and, asc, desc, eq, inArray, isNull, lte, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db, Queryable } from "./pool";
import { connectionLogins, connections } from "./schema";
import { needsReseal, type SealingKeys, seal, unseal } from "./sealed";

const providerBoundPurpose = (provider: ProviderId) => `connections.secret:${provider}`;

export type ConnectionCredential =
  | { method: "api_key"; apiKey: string }
  | { method: "subscription"; authFile: string; signedInAt: Date }
  | { method: "subscription"; oauthToken: string };

export interface ConnectionInfo {
  provider: ProviderId;
  method: ConnectionMethod;
  hint: string;
  updatedAt: Date;
}

export type ConnectionSecret = { method: "api_key"; apiKey: string } | { method: "subscription"; authFile: string } | { method: "subscription"; oauthToken: string };

const Sealed = z.union([z.strictObject({ api_key: z.string() }), z.strictObject({ auth_file: z.string() }), z.strictObject({ oauth_token: z.string() })]);

const sealedJson = (credential: ConnectionCredential) =>
  JSON.stringify(credential.method === "api_key" ? { api_key: credential.apiKey } : "oauthToken" in credential ? { oauth_token: credential.oauthToken } : { auth_file: credential.authFile });

const hintOf = (credential: ConnectionCredential) =>
  credential.method === "api_key"
    ? apiKeyHint(credential.apiKey)
    : "oauthToken" in credential
      ? setupTokenHint(credential.oauthToken)
      : `signed in ${credential.signedInAt.toISOString().slice(0, 10)}`;

const secretOf = (opened: z.infer<typeof Sealed>): ConnectionSecret =>
  "api_key" in opened ? { method: "api_key", apiKey: opened.api_key } : "oauth_token" in opened ? { method: "subscription", oauthToken: opened.oauth_token } : { method: "subscription", authFile: opened.auth_file };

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
  return { secret: secretOf(Sealed.parse(JSON.parse(unseal(keys, providerBoundPurpose(provider), row.secret)))), updatedAt: row.updatedAt };
}

export async function connectionMethod(db: Queryable, provider: ProviderId): Promise<ConnectionMethod | null> {
  const [row] = await db.select({ method: connections.method }).from(connections).where(eq(connections.provider, provider));
  return row?.method ?? null;
}

export async function writeBackLogin(db: Queryable, keys: SealingKeys, provider: LoginProviderId, authFile: string, readAt: Date): Promise<"written" | "stale"> {
  const written = await db
    .update(connections)
    .set({ secret: seal(keys, providerBoundPurpose(provider), JSON.stringify({ auth_file: authFile })), updatedAt: new Date() })
    .where(and(eq(connections.provider, provider), eq(connections.method, "subscription"), eq(connections.updatedAt, readAt)))
    .returning({ provider: connections.provider });
  return written.length === 1 ? "written" : "stale";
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

export interface LoginRow {
  id: string;
  provider: LoginProviderId;
  state: LoginState;
  url: string | null;
  userCode: string | null;
  expiresAt: Date | null;
  error: string | null;
  sandboxId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const loginColumns = {
  id: connectionLogins.id,
  provider: connectionLogins.provider,
  state: connectionLogins.state,
  url: connectionLogins.url,
  userCode: connectionLogins.userCode,
  expiresAt: connectionLogins.expiresAt,
  error: connectionLogins.error,
  sandboxId: connectionLogins.sandboxId,
  createdAt: connectionLogins.createdAt,
  updatedAt: connectionLogins.updatedAt,
};

const isOpen = inArray(connectionLogins.state, [...OPEN_LOGIN_STATES]);

const STALE_LOGIN = "The sign-in stopped without finishing.";
const EXPIRED_LOGIN = "The sign-in link expired.";

export async function openLogin(db: Db, provider: LoginProviderId, id: string, now: Date): Promise<{ login: LoginRow; created: boolean }> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`connection_logins:${provider}`}))`);
    await tx
      .update(connectionLogins)
      .set({ state: "expired", error: EXPIRED_LOGIN, updatedAt: now })
      .where(and(eq(connectionLogins.provider, provider), isOpen, lte(connectionLogins.expiresAt, new Date(now.getTime() - LOGIN_TIMINGS.exitGraceMs))));
    await tx
      .update(connectionLogins)
      .set({ state: "failed", error: STALE_LOGIN, updatedAt: now })
      .where(and(eq(connectionLogins.provider, provider), isOpen, isNull(connectionLogins.expiresAt), lte(connectionLogins.createdAt, new Date(now.getTime() - LOGIN_TIMINGS.startingMs))));
    const [open] = await tx.select(loginColumns).from(connectionLogins).where(and(eq(connectionLogins.provider, provider), isOpen)).orderBy(desc(connectionLogins.createdAt)).limit(1);
    if (open) return { login: open, created: false };
    const [login] = await tx.insert(connectionLogins).values({ id, provider, state: "starting", createdAt: now, updatedAt: now }).returning(loginColumns);
    if (!login) throw new Error(`the ${provider} login was not written`);
    return { login, created: true };
  });
}

export async function getLogin(db: Queryable, id: string): Promise<LoginRow | null> {
  const [row] = await db.select(loginColumns).from(connectionLogins).where(eq(connectionLogins.id, id));
  return row ?? null;
}

export async function latestLogins(db: Queryable): Promise<LoginRow[]> {
  const rows = await db.selectDistinctOn([connectionLogins.provider], loginColumns).from(connectionLogins).orderBy(connectionLogins.provider, desc(connectionLogins.createdAt));
  return rows;
}

async function updateOpen(db: Queryable, id: string, set: Partial<typeof connectionLogins.$inferInsert>, from: readonly OpenLoginState[] = OPEN_LOGIN_STATES): Promise<boolean> {
  const updated = await db
    .update(connectionLogins)
    .set({ ...set, updatedAt: new Date() })
    .where(and(eq(connectionLogins.id, id), inArray(connectionLogins.state, [...from])))
    .returning({ id: connectionLogins.id });
  return updated.length === 1;
}

export const recordLoginSandbox = (db: Queryable, id: string, sandboxId: string) => updateOpen(db, id, { sandboxId });

export const markLoginWaiting = (db: Queryable, id: string, prompt: { url: string; userCode: string | null; expiresAt: Date }) =>
  updateOpen(db, id, { state: "waiting", url: prompt.url, userCode: prompt.userCode, expiresAt: prompt.expiresAt }, ["starting"]);

export const endLogin = (db: Queryable, id: string, state: "failed" | "expired" | "cancelled", error: string | null = null) => updateOpen(db, id, { state, error });

export const cancelLogin = (db: Queryable, id: string) => endLogin(db, id, "cancelled");

export async function approveLogin(db: Db, keys: SealingKeys, id: string, authFile: string, actor: ActorId, now: Date): Promise<ConnectionInfo | null> {
  return db.transaction(async (tx) => {
    const [login] = await tx.select({ provider: connectionLogins.provider }).from(connectionLogins).where(and(eq(connectionLogins.id, id), isOpen)).for("update");
    if (!login) return null;
    const saved = await saveConnection(tx, keys, login.provider, { method: "subscription", authFile, signedInAt: now }, actor);
    await updateOpen(tx, id, { state: "approved", error: null });
    return saved;
  });
}

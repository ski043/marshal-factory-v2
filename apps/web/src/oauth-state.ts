import { type Db, schema } from "@factory/db";
import { and, eq, gt, lte, or, sql } from "drizzle-orm";
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

export interface StateFlow {
  context: string;
  ttlMs: number;
}

const stateMac = (secret: string, context: string, sessionId: string, expires: number, nonce: string) =>
  createHmac("sha256", secret).update(`${context}\0${sessionId}\0${expires}\0${nonce}`).digest("base64url");

export function signState(secret: string, flow: StateFlow, sessionId: string, now: number, nonce: string): string {
  const expires = now + flow.ttlMs;
  return `${expires}.${nonce}.${stateMac(secret, flow.context, sessionId, expires, nonce)}`;
}

const CANONICAL_INTEGER = /^[1-9][0-9]{0,15}$/;

export function stateNonce(secret: string, flow: StateFlow, sessionId: string, state: string | null, now: number): string | null {
  const [expiresText, nonce, mac, ...rest] = state?.split(".") ?? [];
  if (!expiresText || !CANONICAL_INTEGER.test(expiresText) || !nonce || !mac || rest.length > 0) return null;
  const expires = Number(expiresText);
  if (!Number.isSafeInteger(expires) || expires < now) return null;
  const expected = Buffer.from(stateMac(secret, flow.context, sessionId, expires, nonce));
  const given = Buffer.from(mac);
  return given.length === expected.length && timingSafeEqual(given, expected) ? nonce : null;
}

const nonceIdentifier = (context: string, nonce: string) => `${context}:${nonce}`;

export async function issueStateNonce(db: Db, flow: StateFlow, now: number): Promise<string> {
  const nonce = randomBytes(16).toString("base64url");
  await db.insert(schema.verifications).values({ id: randomUUID(), identifier: nonceIdentifier(flow.context, nonce), value: "unused", expiresAt: new Date(now + flow.ttlMs) });
  return nonce;
}

/** True for the first callback that presents the nonce before it expires, and false for every replay. */
export async function consumeStateNonce(db: Db, flow: StateFlow, nonce: string, now: number): Promise<boolean> {
  const t = schema.verifications;
  const identifier = nonceIdentifier(flow.context, nonce);
  const at = new Date(now);
  const thisLiveNonce = and(eq(t.identifier, identifier), gt(t.expiresAt, at));
  const flowsExpiredNonces = and(sql`starts_with(${t.identifier}, ${nonceIdentifier(flow.context, "")})`, lte(t.expiresAt, at));
  const deleted = await db
    .delete(t)
    .where(or(thisLiveNonce, flowsExpiredNonces))
    .returning({ identifier: t.identifier, expiresAt: t.expiresAt });
  return deleted.some((row) => row.identifier === identifier && row.expiresAt > at);
}

/** Checks the state and consumes its nonce: true only for an unaltered, unexpired state of this session's first callback. */
export async function acceptState(db: Db, secret: string, flow: StateFlow, sessionId: string, state: string | null, now: number): Promise<boolean> {
  const nonce = stateNonce(secret, flow, sessionId, state, now);
  return nonce !== null && (await consumeStateNonce(db, flow, nonce, now));
}

export async function issueState(db: Db, secret: string, flow: StateFlow, sessionId: string, now: number): Promise<string> {
  return signState(secret, flow, sessionId, now, await issueStateNonce(db, flow, now));
}

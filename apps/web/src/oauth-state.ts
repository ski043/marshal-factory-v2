import { type Db, schema } from "@factory/db";
import { and, eq, gt } from "drizzle-orm";
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

const STATE_TTL_MS = 60 * 60 * 1000;

/**
 * The `state` of a round trip through another site, such as the GitHub App manifest flow or linking a Slack account. It is
 * bound to the session that started it and to a context naming the flow, so a state from one flow or session opens no other.
 */
const stateMac = (secret: string, context: string, sessionId: string, expires: number, nonce: string) =>
  createHmac("sha256", secret).update(`${context}\0${sessionId}\0${expires}\0${nonce}`).digest("base64url");

export function signState(secret: string, context: string, sessionId: string, now: number, nonce: string): string {
  const expires = now + STATE_TTL_MS;
  return `${expires}.${nonce}.${stateMac(secret, context, sessionId, expires, nonce)}`;
}

export function stateNonce(secret: string, context: string, sessionId: string, state: string | null, now: number): string | null {
  const [expiresText, nonce, mac, ...rest] = state?.split(".") ?? [];
  const expires = Number(expiresText);
  if (!nonce || !mac || rest.length > 0 || !Number.isSafeInteger(expires) || expires < now) return null;
  const expected = Buffer.from(stateMac(secret, context, sessionId, expires, nonce));
  const given = Buffer.from(mac);
  return given.length === expected.length && timingSafeEqual(given, expected) ? nonce : null;
}

const nonceIdentifier = (context: string, nonce: string) => `${context}:${nonce}`;

export async function issueStateNonce(db: Db, context: string, now: number): Promise<string> {
  const nonce = randomBytes(16).toString("base64url");
  await db.insert(schema.verifications).values({ id: randomUUID(), identifier: nonceIdentifier(context, nonce), value: "unused", expiresAt: new Date(now + STATE_TTL_MS) });
  return nonce;
}

/** True for the first callback that presents the nonce within its hour, and false for every replay. */
export async function consumeStateNonce(db: Db, context: string, nonce: string, now: number): Promise<boolean> {
  const t = schema.verifications;
  const consumed = await db
    .delete(t)
    .where(and(eq(t.identifier, nonceIdentifier(context, nonce)), gt(t.expiresAt, new Date(now))))
    .returning({ id: t.id });
  return consumed.length > 0;
}

/** Checks the state and consumes its nonce: true only for an unaltered, unexpired state of this session's first callback. */
export async function acceptState(db: Db, secret: string, context: string, sessionId: string, state: string | null, now: number): Promise<boolean> {
  const nonce = stateNonce(secret, context, sessionId, state, now);
  return nonce !== null && (await consumeStateNonce(db, context, nonce, now));
}

export async function issueState(db: Db, secret: string, context: string, sessionId: string, now: number): Promise<string> {
  return signState(secret, context, sessionId, now, await issueStateNonce(db, context, now));
}

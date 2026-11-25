import { type Db, type GitHubAppInfo, type GitHubAppSecrets, type SavedGitHubApp, schema } from "@factory/db";
import { type AppRegistration, GitHubError } from "@factory/github";
import { and, eq, gt } from "drizzle-orm";
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

const STATE_TTL_MS = 60 * 60 * 1000;
const STATE_CONTEXT = "github-app-manifest";

const stateMac = (secret: string, sessionId: string, expires: number, nonce: string) =>
  createHmac("sha256", secret).update(`${STATE_CONTEXT}\0${sessionId}\0${expires}\0${nonce}`).digest("base64url");

export const manifestState = (secret: string, sessionId: string, now: number, nonce: string) => {
  const expires = now + STATE_TTL_MS;
  return `${expires}.${nonce}.${stateMac(secret, sessionId, expires, nonce)}`;
};

/** The state's nonce when this session issued it, unaltered and unexpired; whether it is still unused is `consumeStateNonce`'s call. */
export function manifestStateNonce(secret: string, sessionId: string, state: string | null, now: number): string | null {
  const [expiresText, nonce, mac, ...rest] = state?.split(".") ?? [];
  const expires = Number(expiresText);
  if (!nonce || !mac || rest.length > 0 || !Number.isSafeInteger(expires) || expires < now) return null;
  const expected = Buffer.from(stateMac(secret, sessionId, expires, nonce));
  const given = Buffer.from(mac);
  return given.length === expected.length && timingSafeEqual(given, expected) ? nonce : null;
}

const nonceIdentifier = (nonce: string) => `${STATE_CONTEXT}:${nonce}`;

export async function issueStateNonce(db: Db, now: number): Promise<string> {
  const nonce = randomBytes(16).toString("base64url");
  await db.insert(schema.verifications).values({ id: randomUUID(), identifier: nonceIdentifier(nonce), value: "unused", expiresAt: new Date(now + STATE_TTL_MS) });
  return nonce;
}

/** True once per nonce: the first callback that presents it deletes it. */
export async function consumeStateNonce(db: Db, nonce: string, now: number): Promise<boolean> {
  const t = schema.verifications;
  const consumed = await db
    .delete(t)
    .where(and(eq(t.identifier, nonceIdentifier(nonce)), gt(t.expiresAt, new Date(now))))
    .returning({ id: t.id });
  return consumed.length > 0;
}

export type ManifestOutcome = SavedGitHubApp | { kind: "refused"; reason: "bad_state" | "missing_code" | "code_rejected" | "wrong_owner" };

export interface ManifestDeps {
  stored(): Promise<GitHubAppInfo | null>;
  convert(code: string): Promise<AppRegistration>;
  save(app: Omit<GitHubAppInfo, "createdAt">, secrets: GitHubAppSecrets): Promise<SavedGitHubApp>;
}

export async function completeManifest(deps: ManifestDeps, input: { code: string | null; stateValid: boolean; owner: string }): Promise<ManifestOutcome> {
  if (!input.stateValid) return { kind: "refused", reason: "bad_state" };
  const before = await deps.stored();
  if (before) return { kind: "already_stored", app: before };
  if (!input.code) return { kind: "refused", reason: "missing_code" };

  let registration: AppRegistration;
  try {
    registration = await deps.convert(input.code);
  } catch (error) {
    if (!(error instanceof GitHubError)) throw error;
    const raced = await deps.stored();
    return raced ? { kind: "already_stored", app: raced } : { kind: "refused", reason: "code_rejected" };
  }
  if (registration.owner.login.toLowerCase() !== input.owner.toLowerCase()) return { kind: "refused", reason: "wrong_owner" };
  return deps.save(
    { appId: registration.id, slug: registration.slug, htmlUrl: registration.html_url, ownerLogin: registration.owner.login, clientId: registration.client_id },
    { clientSecret: registration.client_secret, webhookSecret: registration.webhook_secret, privateKey: registration.pem },
  );
}

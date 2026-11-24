import type { GitHubAppInfo, GitHubAppSecrets, SavedGitHubApp } from "@factory/db";
import { type AppRegistration, GitHubError } from "@factory/github";
import { createHmac, timingSafeEqual } from "node:crypto";

const STATE_TTL_MS = 60 * 60 * 1000;
const STATE_CONTEXT = "github-app-manifest";

const stateMac = (secret: string, sessionId: string, expires: number) =>
  createHmac("sha256", secret).update(`${STATE_CONTEXT}\0${sessionId}\0${expires}`).digest("base64url");

export const manifestState = (secret: string, sessionId: string, now: number) => {
  const expires = now + STATE_TTL_MS;
  return `${expires}.${stateMac(secret, sessionId, expires)}`;
};

export function isManifestState(secret: string, sessionId: string, state: string | null, now: number): boolean {
  const [expiresText, mac] = state?.split(".") ?? [];
  const expires = Number(expiresText);
  if (!mac || !Number.isSafeInteger(expires) || expires < now) return false;
  const expected = Buffer.from(stateMac(secret, sessionId, expires));
  const given = Buffer.from(mac);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export type ManifestOutcome = SavedGitHubApp | { kind: "refused"; reason: "bad_state" | "missing_code" | "code_rejected" };

export interface ManifestDeps {
  stored(): Promise<GitHubAppInfo | null>;
  convert(code: string): Promise<AppRegistration>;
  save(app: Omit<GitHubAppInfo, "createdAt">, secrets: GitHubAppSecrets): Promise<SavedGitHubApp>;
}

export async function completeManifest(deps: ManifestDeps, input: { code: string | null; stateValid: boolean }): Promise<ManifestOutcome> {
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
  return deps.save(
    { appId: registration.id, slug: registration.slug, htmlUrl: registration.html_url, ownerLogin: registration.owner.login, clientId: registration.client_id },
    { clientSecret: registration.client_secret, webhookSecret: registration.webhook_secret, privateKey: registration.pem },
  );
}

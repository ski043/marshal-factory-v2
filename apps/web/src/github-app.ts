import type { GitHubAppInfo, GitHubAppSecrets, SavedGitHubApp } from "@factory/db";
import { type AppRegistration, GitHubError } from "@factory/github";
import type { StateFlow } from "./oauth-state";

export const MANIFEST_STATE_FLOW: StateFlow = { context: "github-app-manifest", ttlMs: 60 * 60 * 1000 };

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

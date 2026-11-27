import { type Db, gitHubAppCredentials, rotateWebhookSecret, type SealingKeys, storedGitHubApp } from "@factory/db";
import { type Fetch, gitHubApp, type HookConfig, HookMissing, noHookStep, webhookUrl } from "@factory/github";
import { randomBytes } from "node:crypto";
import { Refused } from "../failure";

export interface ConfigureWebhookDeps {
  db: Db;
  keys: SealingKeys;
  publicUrl: string;
  fetch?: Fetch;
}

export type ConfigureWebhookResult = { kind: "configured"; hook: HookConfig } | { kind: "no_hook"; step: string };

export async function configureWebhook(deps: ConfigureWebhookDeps): Promise<ConfigureWebhookResult> {
  const [credentials, stored] = await Promise.all([gitHubAppCredentials(deps.db, deps.keys), storedGitHubApp(deps.db)]);
  if (!credentials || !stored) throw new Refused("no GitHub App is set up");
  const secret = randomBytes(32).toString("hex");
  const app = gitHubApp(credentials, deps.fetch ? { fetch: deps.fetch } : {});
  try {
    const hook = await rotateWebhookSecret(deps.db, deps.keys, secret, () => app.setHook({ url: webhookUrl(deps.publicUrl), secret }));
    return { kind: "configured", hook };
  } catch (error) {
    if (error instanceof HookMissing) return { kind: "no_hook", step: noHookStep(stored.slug, deps.publicUrl) };
    throw error;
  }
}

import { type Db, gitHubAppCredentials, rotateWebhookSecret, type SealingKeys } from "@factory/db";
import { type Fetch, gitHubApp, type HookConfig, WEBHOOK_PATH } from "@factory/github";
import { randomBytes } from "node:crypto";
import { Refused } from "../failure";

export interface ConfigureWebhookDeps {
  db: Db;
  keys: SealingKeys;
  publicUrl: string;
  fetch?: Fetch;
}

export async function configureWebhook(deps: ConfigureWebhookDeps): Promise<{ hook: HookConfig }> {
  const credentials = await gitHubAppCredentials(deps.db, deps.keys);
  if (!credentials) throw new Refused("no GitHub App is set up");
  const secret = randomBytes(32).toString("hex");
  const app = gitHubApp(credentials, deps.fetch ? { fetch: deps.fetch } : {});
  const hook = await rotateWebhookSecret(deps.db, deps.keys, secret, () => app.setHook({ url: new URL(WEBHOOK_PATH, deps.publicUrl).toString(), secret }));
  return { hook };
}

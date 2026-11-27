import { type Db, gitHubAppCredentials, type SealingKeys, setWebhookSecret } from "@factory/db";
import { type Fetch, gitHubApp, type HookConfig, WEBHOOK_PATH } from "@factory/github";
import { randomBytes } from "node:crypto";
import { Refused } from "../failure";

export interface ConfigureWebhookDeps {
  db: Db;
  keys: SealingKeys;
  publicUrl: string;
  fetch?: Fetch;
}

/**
 * Seal first, then PATCH, so GitHub never holds a secret the factory lacks. A crash between the two leaves GitHub on the old
 * secret, which fails signatures until the operator presses Configure webhook again. Active and the events stay the operator's.
 */
export async function configureWebhook(deps: ConfigureWebhookDeps): Promise<{ hook: HookConfig }> {
  const credentials = await gitHubAppCredentials(deps.db, deps.keys);
  if (!credentials) throw new Refused("no GitHub App is set up");
  const secret = randomBytes(32).toString("hex");
  await setWebhookSecret(deps.db, deps.keys, secret);
  const hook = await gitHubApp(credentials, deps.fetch ? { fetch: deps.fetch } : {}).setHook({ url: new URL(WEBHOOK_PATH, deps.publicUrl).toString(), secret });
  return { hook };
}

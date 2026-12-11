import { actorOf } from "@factory/core";
import { createDatabase, saveSourceConnection, schema, sealingKeysFrom } from "@factory/db";
import { FakeIdentityProvider } from "@factory/testing";
import { eq } from "drizzle-orm";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "../../../..");

function runEnv(): Record<string, string> {
  const file = join(process.env.VERIFY_RUN_DIR ?? join(REPO_ROOT, ".verify/current"), "env");
  if (!existsSync(file)) throw new Error(`no run env at ${file}. Start one with .claude/skills/verify/scripts/up.sh`);
  return Object.fromEntries([...readFileSync(file, "utf8").matchAll(/^([A-Z_]+)=(.*)$/gm)].map((m) => [m[1]!, m[2]!]));
}

export const SLACK_TEAM = "T0VERIFY";
export const LINEAR_ORG = "org-verify";
const CLIENTS = { slack: ["verify-slack-client", "verify-slack-secret"], linear: ["verify-linear-client", "verify-linear-secret"] } as const;

export interface ServedIdentity {
  fake: FakeIdentityProvider;
  stop: () => Promise<void>;
}

/**
 * Serves a FakeIdentityProvider where the run's dashboard sends account linking (FACTORY_LOCAL_IDENTITY_URL). The dashboard puts
 * the real host first in the path, so `/slack.com/openid/connect/authorize` is Slack's authorize page, which approves at once
 * as whoever `fake.signInAs` names.
 */
export async function serveFakeIdentity(): Promise<ServedIdentity> {
  const base = runEnv().FACTORY_LOCAL_IDENTITY_URL;
  if (!base) throw new Error("the run has no FACTORY_LOCAL_IDENTITY_URL; restart it with this checkout's up.sh");
  const fake = new FakeIdentityProvider();
  for (const [clientId, secret] of Object.values(CLIENTS)) fake.addClient(clientId, secret);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: Number(new URL(base).port),
    async fetch(request) {
      const local = new URL(request.url);
      const [, host, ...rest] = local.pathname.split("/");
      const real = `https://${host}/${rest.join("/")}${local.search}`;
      if (request.method === "GET" && real.includes("/authorize")) return Response.redirect(fake.authorize(real).href, 302);
      const body = await request.text();
      return fake.fetch(real, { method: request.method, headers: request.headers, ...(body ? { body } : {}) });
    },
  });
  return { fake, stop: () => server.stop(true) };
}

/**
 * Stores the source connection the owner's setup page will store once it exists: connected, with the fake's OAuth client, or
 * without one (`oauth: false`) to show what a member sees before the owner adds it. `workspaceId` connects another team or organization.
 */
export async function seedConnection(source: "slack" | "linear", { oauth, workspaceId }: { oauth: boolean; workspaceId?: string }): Promise<void> {
  const env = runEnv();
  const database = createDatabase(env.DATABASE_URL ?? "", 1);
  const keys = sealingKeysFrom(env);
  const [clientId, clientSecret] = oauth ? CLIENTS[source] : [null, null];
  try {
    const [owner] = await database.db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.githubLogin, "octocat"));
    const by = actorOf(owner?.id ?? "verify");
    if (source === "slack") {
      const config = { teamId: workspaceId ?? SLACK_TEAM, teamName: "Verify", botUserId: "B0VERIFY", oauthClientId: clientId, notify: { kind: "owner_dm" as const } };
      await saveSourceConnection(database.db, keys, "slack", { config, inbound: { signingSecret: "verify-signing", oauthClientSecret: clientSecret }, outbound: { botToken: "xoxb-verify" }, state: "connected" }, by);
    } else {
      const config = { organizationId: workspaceId ?? LINEAR_ORG, organizationName: "Verify", urlKey: "verify", webhookId: null, defaultRepo: null, oauthClientId: clientId };
      await saveSourceConnection(database.db, keys, "linear", { config, inbound: { webhookSecret: null, oauthClientSecret: clientSecret }, outbound: { apiKey: "lin_verify" }, state: "connected" }, by);
    }
  } finally {
    await database.end();
  }
}

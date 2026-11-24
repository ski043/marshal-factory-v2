import { z } from "zod";
import type { Queryable } from "./pool";
import { githubApp } from "./schema";
import { type SealingKey, seal, unseal } from "./sealed";

const PURPOSE = "github_app.secrets";

export interface GitHubAppInfo {
  appId: number;
  slug: string;
  htmlUrl: string;
  ownerLogin: string;
  clientId: string;
  createdAt: Date;
}

export interface GitHubAppSecrets {
  clientSecret: string;
  webhookSecret: string | null;
  privateKey: string;
}

const Secrets = z.strictObject({ clientSecret: z.string(), webhookSecret: z.string().nullable(), privateKey: z.string() });

const info = (row: typeof githubApp.$inferSelect): GitHubAppInfo => ({
  appId: row.appId,
  slug: row.slug,
  htmlUrl: row.htmlUrl,
  ownerLogin: row.ownerLogin,
  clientId: row.clientId,
  createdAt: row.createdAt,
});

/** The first App saved stays. A later save returns that App, so the caller learns its own registration was not kept. */
export async function saveGitHubApp(db: Queryable, key: SealingKey, app: Omit<GitHubAppInfo, "createdAt">, secrets: GitHubAppSecrets): Promise<GitHubAppInfo> {
  await db
    .insert(githubApp)
    .values({ ...app, secrets: seal(key, PURPOSE, JSON.stringify(secrets)) })
    .onConflictDoNothing();
  const stored = await storedGitHubApp(db);
  if (!stored) throw new Error("The GitHub App row vanished right after it was saved");
  return stored;
}

export async function storedGitHubApp(db: Queryable): Promise<GitHubAppInfo | null> {
  const [row] = await db.select().from(githubApp);
  return row ? info(row) : null;
}

/** App id and private key for minting tokens. Only the Workflow side and the setup page's installation check call this. */
export async function gitHubAppCredentials(db: Queryable, key: SealingKey): Promise<{ appId: string; privateKey: string } | null> {
  const [row] = await db.select({ appId: githubApp.appId, secrets: githubApp.secrets }).from(githubApp);
  if (!row) return null;
  const { privateKey } = Secrets.parse(JSON.parse(unseal(key, PURPOSE, row.secrets)));
  return { appId: String(row.appId), privateKey };
}

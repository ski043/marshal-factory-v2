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

export type SavedGitHubApp = { kind: "saved"; app: GitHubAppInfo } | { kind: "already_stored"; app: GitHubAppInfo };

export async function saveGitHubApp(db: Queryable, key: SealingKey, app: Omit<GitHubAppInfo, "createdAt">, secrets: GitHubAppSecrets): Promise<SavedGitHubApp> {
  const [inserted] = await db
    .insert(githubApp)
    .values({ ...app, secrets: seal(key, PURPOSE, JSON.stringify(secrets)) })
    .onConflictDoNothing()
    .returning();
  if (inserted) return { kind: "saved", app: info(inserted) };
  const stored = await storedGitHubApp(db);
  if (!stored) throw new Error("The GitHub App row vanished right after it was saved");
  return { kind: "already_stored", app: stored };
}

export async function storedGitHubApp(db: Queryable): Promise<GitHubAppInfo | null> {
  const [row] = await db.select().from(githubApp);
  return row ? info(row) : null;
}

export async function gitHubAppCredentials(db: Queryable, key: SealingKey): Promise<{ appId: string; privateKey: string } | null> {
  const [row] = await db.select({ appId: githubApp.appId, secrets: githubApp.secrets }).from(githubApp);
  if (!row) return null;
  const { privateKey } = Secrets.parse(JSON.parse(unseal(key, PURPOSE, row.secrets)));
  return { appId: String(row.appId), privateKey };
}

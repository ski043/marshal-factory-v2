import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db, Queryable } from "./pool";
import { githubApp } from "./schema";
import { needsReseal, type SealingKeys, seal, unseal } from "./sealed";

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

export async function saveGitHubApp(db: Queryable, keys: SealingKeys, app: Omit<GitHubAppInfo, "createdAt">, secrets: GitHubAppSecrets): Promise<SavedGitHubApp> {
  const [inserted] = await db
    .insert(githubApp)
    .values({ ...app, secrets: seal(keys, PURPOSE, JSON.stringify(secrets)) })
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

export async function gitHubAppCredentials(db: Queryable, keys: SealingKeys): Promise<{ appId: string; privateKey: string } | null> {
  const [row] = await db.select({ appId: githubApp.appId, secrets: githubApp.secrets }).from(githubApp);
  if (!row) return null;
  const { privateKey } = Secrets.parse(JSON.parse(unseal(keys, PURPOSE, row.secrets)));
  return { appId: String(row.appId), privateKey };
}

export async function resealGitHubApp(db: Queryable, keys: SealingKeys): Promise<"resealed" | "current" | "none"> {
  const [row] = await db.select({ secrets: githubApp.secrets }).from(githubApp);
  if (!row) return "none";
  if (!needsReseal(keys, row.secrets)) return "current";
  const updated = await db
    .update(githubApp)
    .set({ secrets: seal(keys, PURPOSE, unseal(keys, PURPOSE, row.secrets)) })
    .where(eq(githubApp.secrets, row.secrets))
    .returning({ secrets: githubApp.secrets });
  if (updated.length !== 1) throw new Error("github_app.secrets changed while it was being re-sealed; run reseal again");
  return "resealed";
}

export async function webhookSecret(db: Queryable, keys: SealingKeys): Promise<string | null> {
  const [row] = await db.select({ secrets: githubApp.secrets }).from(githubApp);
  return row ? Secrets.parse(JSON.parse(unseal(keys, PURPOSE, row.secrets))).webhookSecret : null;
}

export async function setWebhookSecret(db: Queryable, keys: SealingKeys, secret: string | null): Promise<void> {
  const [row] = await db.select({ secrets: githubApp.secrets }).from(githubApp);
  if (!row) throw new Error("no GitHub App is stored, so there is no webhook to configure");
  const secrets = Secrets.parse(JSON.parse(unseal(keys, PURPOSE, row.secrets)));
  const updated = await db
    .update(githubApp)
    .set({ secrets: seal(keys, PURPOSE, JSON.stringify({ ...secrets, webhookSecret: secret })) })
    .where(eq(githubApp.secrets, row.secrets))
    .returning({ secrets: githubApp.secrets });
  if (updated.length !== 1) throw new Error("github_app.secrets changed while the webhook secret was being set; run configureWebhook again");
}

/**
 * One rotation at a time, GitHub's update included: two overlapping rotations could otherwise leave GitHub signing with
 * one secret while the receiver checks the other. The lock's transaction stays open across `publish`; the seal commits
 * on its own connection first, so GitHub never holds a secret the factory lacks. A `publish` that throws puts the previous
 * secret back, so a refused update never changes what the receiver verifies against.
 */
export async function rotateWebhookSecret<T>(db: Db, keys: SealingKeys, secret: string, publish: () => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('github_app.webhook_rotation'))`);
    const previous = await webhookSecret(db, keys);
    await setWebhookSecret(db, keys, secret);
    try {
      return await publish();
    } catch (error) {
      await setWebhookSecret(db, keys, previous);
      throw error;
    }
  });
}

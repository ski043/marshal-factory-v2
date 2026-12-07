import type { ActorId, RepoFullName } from "@factory/core";
import { and, asc, eq } from "drizzle-orm";
import type { Queryable } from "./pool";
import { repoSecrets } from "./schema";
import { needsReseal, type SealingKeys, seal, unseal } from "./sealed";

/** The associated data binds a sealed value to its repo and name, so a ciphertext copied to another row fails to open. */
const purposeOf = (repo: RepoFullName, name: string) => `repo-secret:${repo}:${name}`;

/** What anyone but the setup step may know of a saved secret. */
export interface RepoSecretInfo {
  repo: RepoFullName;
  name: string;
  updatedAt: Date;
}

export interface RepoSecret {
  name: string;
  value: string;
}

export async function saveRepoSecret(db: Queryable, keys: SealingKeys, secret: { repo: RepoFullName; name: string; value: string }, actor: ActorId): Promise<RepoSecretInfo> {
  const row = { sealed: seal(keys, purposeOf(secret.repo, secret.name), secret.value), updatedBy: actor, updatedAt: new Date() };
  const [saved] = await db
    .insert(repoSecrets)
    .values({ repo: secret.repo, name: secret.name, ...row })
    .onConflictDoUpdate({ target: [repoSecrets.repo, repoSecrets.name], set: row })
    .returning({ repo: repoSecrets.repo, name: repoSecrets.name, updatedAt: repoSecrets.updatedAt });
  if (!saved) throw new Error(`the secret ${secret.name} of ${secret.repo} was not written`);
  return saved;
}

export async function deleteRepoSecret(db: Queryable, repo: RepoFullName, name: string): Promise<boolean> {
  const deleted = await db
    .delete(repoSecrets)
    .where(and(eq(repoSecrets.repo, repo), eq(repoSecrets.name, name)))
    .returning({ name: repoSecrets.name });
  return deleted.length === 1;
}

/** Names and times only: no value, sealed or not, leaves this module but through `unsealRepoSecrets`. */
export async function listRepoSecrets(db: Queryable): Promise<RepoSecretInfo[]> {
  return db
    .select({ repo: repoSecrets.repo, name: repoSecrets.name, updatedAt: repoSecrets.updatedAt })
    .from(repoSecrets)
    .orderBy(asc(repoSecrets.repo), asc(repoSecrets.name));
}

/** For the Workflow side only; lint keeps apps/web from importing it. */
export async function unsealRepoSecrets(db: Queryable, keys: SealingKeys, repo: RepoFullName): Promise<RepoSecret[]> {
  const rows = await db.select({ name: repoSecrets.name, sealed: repoSecrets.sealed }).from(repoSecrets).where(eq(repoSecrets.repo, repo)).orderBy(asc(repoSecrets.name));
  return rows.map((row) => ({ name: row.name, value: unseal(keys, purposeOf(repo, row.name), row.sealed) }));
}

export async function resealRepoSecrets(db: Queryable, keys: SealingKeys): Promise<{ resealed: number; current: number }> {
  const rows = await db.select({ repo: repoSecrets.repo, name: repoSecrets.name, sealed: repoSecrets.sealed }).from(repoSecrets);
  let resealed = 0;
  for (const row of rows) {
    if (!needsReseal(keys, row.sealed)) continue;
    const purpose = purposeOf(row.repo, row.name);
    const updated = await db
      .update(repoSecrets)
      .set({ sealed: seal(keys, purpose, unseal(keys, purpose, row.sealed)) })
      .where(and(eq(repoSecrets.repo, row.repo), eq(repoSecrets.name, row.name), eq(repoSecrets.sealed, row.sealed)))
      .returning({ name: repoSecrets.name });
    if (updated.length !== 1) throw new Error(`the secret ${row.name} of ${row.repo} changed while it was being re-sealed; run reseal again`);
    resealed++;
  }
  return { resealed, current: rows.length - resealed };
}

import type { ActorId, RepoFullName } from "@factory/core";
import { repoSecretRemoved, repoSecretSaved } from "@factory/events";
import { and, asc, eq } from "drizzle-orm";
import type { Db, Queryable } from "./pool";
import { recordRepoFact, wasRecorded } from "./repos";
import { repoSecrets } from "./schema";
import { needsReseal, type SealingKeys, seal, unseal } from "./sealed";
import { withRetries } from "./store";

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

export type RepoSecretRequest = { repo: RepoFullName; name: string; by: ActorId; requestId: string };

/** Writes the sealed row and a `repo.secret_saved` that names the secret, never its value. */
export async function saveRepoSecret(db: Db, keys: SealingKeys, { repo, name, value, by, requestId }: RepoSecretRequest & { value: string }): Promise<"saved" | "repeated"> {
  const key = `repo.secret_saved:${repo}:${name}:${requestId}`;
  return withRetries(() =>
    db.transaction(async (tx) => {
      if (await wasRecorded(tx, key)) return "repeated";
      const row = { sealed: seal(keys, purposeOf(repo, name), value), updatedBy: by, updatedAt: new Date() };
      await tx
        .insert(repoSecrets)
        .values({ repo, name, ...row })
        .onConflictDoUpdate({ target: [repoSecrets.repo, repoSecrets.name], set: row });
      await recordRepoFact(tx, repo, repoSecretSaved, { by, request_id: requestId, name }, key);
      return "saved";
    }),
  );
}

export async function deleteRepoSecret(db: Db, { repo, name, by, requestId }: RepoSecretRequest): Promise<"removed" | "not_found" | "repeated"> {
  const key = `repo.secret_removed:${repo}:${name}:${requestId}`;
  return withRetries(() =>
    db.transaction(async (tx) => {
      if (await wasRecorded(tx, key)) return "repeated";
      const deleted = await tx
        .delete(repoSecrets)
        .where(and(eq(repoSecrets.repo, repo), eq(repoSecrets.name, name)))
        .returning({ name: repoSecrets.name });
      if (deleted.length === 0) return "not_found";
      await recordRepoFact(tx, repo, repoSecretRemoved, { by, request_id: requestId, name }, key);
      return "removed";
    }),
  );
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

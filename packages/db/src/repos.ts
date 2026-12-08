import type { Autonomy, RepoFullName } from "@factory/core";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { Queryable } from "./pool";
import { repos } from "./schema";

export interface RepoRow {
  fullName: RepoFullName;
  enabled: boolean;
  autonomy: Autonomy;
}

const COLUMNS = { fullName: repos.fullName, enabled: repos.enabled, autonomy: repos.autonomy };

export function listRepos(db: Queryable): Promise<RepoRow[]> {
  return db.select(COLUMNS).from(repos).orderBy(asc(repos.fullName));
}

export async function isEnabledRepo(db: Queryable, name: RepoFullName): Promise<boolean> {
  const [row] = await db
    .select({ fullName: repos.fullName })
    .from(repos)
    .where(and(eq(repos.fullName, name), eq(repos.enabled, true)));
  return row !== undefined;
}

export async function isRegisteredRepo(db: Queryable, name: RepoFullName): Promise<boolean> {
  const [row] = await db.select({ fullName: repos.fullName }).from(repos).where(eq(repos.fullName, name));
  return row !== undefined;
}

/** Registers the repo with the table defaults; a repo already registered keeps its row as it is. */
export async function seedRepo(db: Queryable, name: RepoFullName): Promise<void> {
  await db.insert(repos).values({ fullName: name }).onConflictDoNothing();
}

/** Registers the repo enabled; a repo already registered is enabled again and keeps its other settings. */
export async function addRepo(db: Queryable, name: RepoFullName): Promise<void> {
  await db.insert(repos).values({ fullName: name, enabled: true }).onConflictDoUpdate({ target: repos.fullName, set: { enabled: true } });
}

/** False when the repo is not registered. */
export async function setRepoEnabled(db: Queryable, name: RepoFullName, enabled: boolean): Promise<boolean> {
  const updated = await db.update(repos).set({ enabled }).where(eq(repos.fullName, name)).returning({ fullName: repos.fullName });
  return updated.length > 0;
}

/** Disables each named repo that is registered and enabled, and returns those it disabled. GitHub matches repo names without case. */
export async function disableRepos(db: Queryable, names: readonly RepoFullName[]): Promise<RepoFullName[]> {
  if (names.length === 0) return [];
  const updated = await db
    .update(repos)
    .set({ enabled: false })
    .where(and(inArray(sql`lower(${repos.fullName})`, names.map((name) => name.toLowerCase())), eq(repos.enabled, true)))
    .returning({ fullName: repos.fullName });
  return updated.map((row) => row.fullName).sort();
}

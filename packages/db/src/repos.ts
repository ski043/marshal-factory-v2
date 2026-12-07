import type { Autonomy, RepoFullName } from "@factory/core";
import { and, asc, eq } from "drizzle-orm";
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

/** Registers the repo with the table defaults; a repo already registered keeps its row as it is. */
export async function seedRepo(db: Queryable, name: RepoFullName): Promise<void> {
  await db.insert(repos).values({ fullName: name }).onConflictDoNothing();
}

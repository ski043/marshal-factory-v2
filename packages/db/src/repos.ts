import { type ActorId, type JobId, type RepoFullName, RepoPolicy, repoPolicyChanges } from "@factory/core";
import { repoPolicyChanged } from "@factory/events";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { Db, Queryable } from "./pool";
import { streamHead } from "./read";
import { events, jobs, repos } from "./schema";
import { insertEvents, withRetries } from "./store";
import { repoStream } from "./streams";

export interface RepoRow {
  fullName: RepoFullName;
  enabled: boolean;
  policy: RepoPolicy;
}

const POLICY = { autonomy: repos.autonomy, maxRunning: repos.maxRunning, defaultHarness: repos.defaultHarness, defaultModel: repos.defaultModel };

const rowOf = ({ fullName, enabled, ...policy }: { fullName: RepoFullName; enabled: boolean } & RepoPolicy): RepoRow => ({ fullName, enabled, policy });

export async function listRepos(db: Queryable): Promise<RepoRow[]> {
  return (await db.select({ fullName: repos.fullName, enabled: repos.enabled, ...POLICY }).from(repos).orderBy(asc(repos.fullName))).map(rowOf);
}

export async function enabledRepo(db: Queryable, name: RepoFullName): Promise<RepoRow | null> {
  const [row] = await db
    .select({ fullName: repos.fullName, enabled: repos.enabled, ...POLICY })
    .from(repos)
    .where(and(eq(repos.fullName, name), eq(repos.enabled, true)));
  return row ? rowOf(row) : null;
}

export async function isEnabledRepo(db: Queryable, name: RepoFullName): Promise<boolean> {
  return (await enabledRepo(db, name)) !== null;
}

export type RepoPolicyChange = { repo: RepoFullName; next: RepoPolicy; by: ActorId; requestId: string };
export type RepoPolicyResult = "changed" | "unchanged" | "repeated" | "not_registered";

/** Writes the row and its `repo.policy_changed` fact in one transaction. A repeated request id or a policy that matches the row writes nothing. */
export async function setRepoPolicy(db: Db, input: RepoPolicyChange): Promise<RepoPolicyResult> {
  const next = RepoPolicy.parse(input.next);
  const key = `repo.policy_changed:${input.requestId}`;
  const stream = repoStream(input.repo);
  return withRetries(() =>
    db.transaction(async (tx): Promise<RepoPolicyResult> => {
      const [current] = await tx.select(POLICY).from(repos).where(eq(repos.fullName, input.repo)).for("update");
      if (!current) return "not_registered";
      if ((await tx.select({ key: events.idempotencyKey }).from(events).where(eq(events.idempotencyKey, key))).length > 0) return "repeated";
      const changes = repoPolicyChanges(current, next);
      if (Object.keys(changes).length === 0) return "unchanged";
      const payload = { by: input.by, request_id: input.requestId, changes };
      await insertEvents(tx, stream, [{ type: repoPolicyChanged, source: "web", payload, idempotencyKey: key }], { expectedVersion: await streamHead(tx, stream) });
      await tx.update(repos).set(next).where(eq(repos.fullName, input.repo));
      return "changed";
    }),
  );
}

/** The repo's jobs whose pull request waits on a merge decision, which the repo's autonomy shapes. */
export async function jobsAwaitingMerge(db: Queryable, repo: RepoFullName): Promise<JobId[]> {
  const rows = await db.select({ id: jobs.id }).from(jobs).where(and(eq(jobs.repo, repo), eq(jobs.stage, "pr")));
  return rows.map((row) => row.id as JobId);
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

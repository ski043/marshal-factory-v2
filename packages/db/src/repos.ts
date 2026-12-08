import { type ActorId, type JobId, type RepoFullName, RepoPolicy, repoPolicyChanges } from "@factory/core";
import { type EventSpec, repoAdded, repoEnabledChanged, repoPolicyChanged } from "@factory/events";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { z } from "zod";
import type { Db, Queryable, Tx } from "./pool";
import { streamHead } from "./read";
import { events, jobs, repos } from "./schema";
import { insertEvents, withRetries } from "./store";
import { repoStream } from "./streams";

export interface RepoRow {
  fullName: RepoFullName;
  enabled: boolean;
  policy: RepoPolicy;
}

const POLICY = { autonomy: repos.autonomy, maxRunning: repos.maxRunning, defaultHarness: repos.defaultHarness, defaultModel: repos.defaultModel, requireBugbot: repos.requireBugbot };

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

/** Whether a fact under this key is already in the log: a repeated request writes nothing again. */
export const wasRecorded = async (tx: Tx, key: string) => (await tx.select({ key: events.idempotencyKey }).from(events).where(eq(events.idempotencyKey, key))).length > 0;

/** Appends one fact a person caused to the repo's stream, right after the stream's head. */
export async function recordRepoFact<S extends z.ZodType>(tx: Tx, repo: RepoFullName, type: EventSpec<string, S, "repo">, payload: z.input<S>, key: string): Promise<void> {
  const stream = repoStream(repo);
  await insertEvents(tx, stream, [{ type, source: "web", payload, idempotencyKey: key }], { expectedVersion: await streamHead(tx, stream) });
}

export type RepoPolicyChange = { repo: RepoFullName; next: RepoPolicy; by: ActorId; requestId: string };
export type RepoPolicyResult = "changed" | "unchanged" | "repeated" | "not_registered";

export async function setRepoPolicy(db: Db, input: RepoPolicyChange): Promise<RepoPolicyResult> {
  const next = RepoPolicy.parse(input.next);
  const key = `repo.policy_changed:${input.repo}:${input.requestId}`;
  return withRetries(() =>
    db.transaction(async (tx): Promise<RepoPolicyResult> => {
      const [current] = await tx.select(POLICY).from(repos).where(eq(repos.fullName, input.repo)).for("update");
      if (!current) return "not_registered";
      if (await wasRecorded(tx, key)) return "repeated";
      const changes = repoPolicyChanges(current, next);
      if (Object.keys(changes).length === 0) return "unchanged";
      await recordRepoFact(tx, input.repo, repoPolicyChanged, { by: input.by, request_id: input.requestId, changes }, key);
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

export type RepoRequest = { repo: RepoFullName; by: ActorId; requestId: string };
export type AddRepoResult = "added" | "enabled" | "unchanged" | "repeated";

/** Registers the repo enabled, or enables it again keeping its other settings. Writes `repo.added` for a new row and `repo.enabled_changed` for a disabled one. */
export async function addRepo(db: Db, request: RepoRequest): Promise<AddRepoResult> {
  const { repo, by, requestId } = request;
  const key = `repo.added:${repo}:${requestId}`;
  return withRetries(() =>
    db.transaction(async (tx): Promise<AddRepoResult> => {
      if (await wasRecorded(tx, key)) return "repeated";
      const inserted = await tx.insert(repos).values({ fullName: repo, enabled: true }).onConflictDoNothing().returning({ fullName: repos.fullName });
      if (inserted.length > 0) {
        await recordRepoFact(tx, repo, repoAdded, { by, request_id: requestId }, key);
        return "added";
      }
      return (await setEnabled(tx, request, true)) === "changed" ? "enabled" : "unchanged";
    }),
  );
}

export type RepoEnabledResult = "changed" | "unchanged" | "repeated" | "not_registered";

async function setEnabled(tx: Tx, { repo, by, requestId }: RepoRequest, enabled: boolean): Promise<RepoEnabledResult> {
  const key = `repo.enabled_changed:${repo}:${requestId}`;
  const [current] = await tx.select({ enabled: repos.enabled }).from(repos).where(eq(repos.fullName, repo)).for("update");
  if (!current) return "not_registered";
  if (await wasRecorded(tx, key)) return "repeated";
  if (current.enabled === enabled) return "unchanged";
  await recordRepoFact(tx, repo, repoEnabledChanged, { by, request_id: requestId, enabled }, key);
  await tx.update(repos).set({ enabled }).where(eq(repos.fullName, repo));
  return "changed";
}

export async function setRepoEnabled(db: Db, request: RepoRequest, enabled: boolean): Promise<RepoEnabledResult> {
  return withRetries(() => db.transaction((tx) => setEnabled(tx, request, enabled)));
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

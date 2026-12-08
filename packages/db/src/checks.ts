import { AttemptNumber, type EvidenceCheck, JobId, type RecipeHash, RepoFullName, SWEEP, type SandboxOwner } from "@factory/core";
import { checksFinished, checksStarted, sandboxReserved } from "@factory/events";
import { and, eq, gt, inArray, sql } from "drizzle-orm";
import { checksSandboxNameOf } from "./jobs";
import type { Db, Queryable } from "./pool";
import { readStream } from "./read";
import { events, jobs } from "./schema";
import { insertEvents, withRetries } from "./store";
import { attemptStream, parseStream } from "./streams";
import { wakeJob } from "./wakes";

/** One head of one attempt: what a runChecks run checks. */
export interface ChecksRef {
  job: JobId;
  attempt: AttemptNumber;
  sha: string;
}

/** What a run found. `error` says why there are no results at all; a failed setup is a failed check, not an error. */
export interface ChecksEvidence {
  clean: boolean;
  checks: EvidenceCheck[];
  error: string | null;
}

export type ChecksFact = { kind: "started"; runId: string } | { kind: "finished"; evidence: ChecksEvidence };

export const checksFinishedKey = ({ job, attempt, sha }: ChecksRef) => `checks-finished:${job}#${attempt}:${sha}`;

/**
 * The only writer of checks.started and checks.finished. Neither is fenced: the run and the reactor write beside runTurn on
 * the attempt stream, and the key alone dedupes. A lost run's finished takes the key a result would, so the first stands.
 */
export async function recordChecksFact(db: Db, ref: ChecksRef, fact: ChecksFact): Promise<"recorded" | "already"> {
  const stream = attemptStream(ref.job, ref.attempt);
  return withRetries(() =>
    db.transaction(async (tx) => {
      if (fact.kind === "started") {
        const [row] = await insertEvents(tx, stream, [{ type: checksStarted, source: "workflows", payload: { sha: ref.sha, run_id: fact.runId }, idempotencyKey: `checks-started:${ref.job}#${ref.attempt}:${ref.sha}` }]);
        return row?.inserted ? "recorded" : "already";
      }
      const [job] = await tx.select({ key: jobs.key, repo: jobs.repo }).from(jobs).where(eq(jobs.id, ref.job));
      if (!job) throw new Error(`job ${ref.job} was never claimed`);
      const payload = { jobKey: job.key, attempt: ref.attempt, repo: RepoFullName.parse(job.repo), sha: ref.sha, producer: "runner", source: "recipe", ...fact.evidence } as const;
      const [row] = await insertEvents(tx, stream, [{ type: checksFinished, source: "workflows", payload, idempotencyKey: checksFinishedKey(ref) }]);
      if (!row?.inserted) return "already";
      await wakeJob(tx, ref.job);
      return "recorded";
    }),
  );
}

export interface ChecksTarget {
  repo: RepoFullName;
  key: string;
  /** The recipe sandbox.reserved pinned for the attempt; null when the repo had none. */
  recipe: RecipeHash | null;
  finished: boolean;
}

export async function loadChecksTarget(db: Queryable, ref: ChecksRef): Promise<ChecksTarget> {
  const [job] = await db.select({ key: jobs.key, repo: jobs.repo }).from(jobs).where(eq(jobs.id, ref.job));
  if (!job) throw new Error(`job ${ref.job} was never claimed`);
  let recipe: RecipeHash | null = null;
  let finished = false;
  for (const fact of await readStream(db, attemptStream(ref.job, ref.attempt), 0, 10_000)) {
    if (fact.type === sandboxReserved.type) recipe = sandboxReserved.payload.parse(fact.payload).recipe_hash ?? null;
    else if (fact.type === checksFinished.type) finished ||= checksFinished.payload.parse(fact.payload).sha === ref.sha;
  }
  return { repo: RepoFullName.parse(job.repo), key: job.key, recipe, finished };
}

/** Owners of checks sandboxes started in the window a run can still use one; an older sandbox is swept by its age. */
export async function checksOwners(db: Queryable, names: readonly string[]): Promise<Map<string, SandboxOwner>> {
  const owners = new Map<string, SandboxOwner>();
  if (names.length === 0) return owners;
  const rows = await db
    .select({ stream: events.stream, type: events.type, sha: sql<string>`${events.payload}->>'sha'` })
    .from(events)
    .where(and(inArray(events.type, [checksStarted.type, checksFinished.type]), gt(events.createdAt, sql`now() - make_interval(secs => ${SWEEP.checksKeepMs / 1000})`)));
  const finished = new Set(rows.filter((r) => r.type === checksFinished.type).map((r) => `${r.stream}:${r.sha}`));
  const wanted = new Set(names);
  for (const row of rows) {
    const key = parseStream(row.stream);
    if (row.type !== checksStarted.type || key.kind !== "attempt") continue;
    const name = checksSandboxNameOf(JobId.parse(key.job), AttemptNumber.parse(key.attempt), row.sha);
    if (wanted.has(name)) owners.set(name, { kind: "checks", finished: finished.has(`${row.stream}:${row.sha}`) });
  }
  return owners;
}

import type { JobId, RepoFullName, Stage } from "@factory/core";
import { desc, sql } from "drizzle-orm";
import type { Queryable } from "./pool";
import { jobs } from "./schema";

export interface JobSummary {
  id: JobId;
  title: string;
  repo: RepoFullName;
  stage: Stage;
  claimedAt: Date;
  lastActivityAt: Date;
  /** Ended turns' costs plus a running turn's session cost so far; null when no cost was reported. */
  costUsd: number | null;
}

const timestamp = (value: unknown) => new Date(value as string);
// A column interpolated into a correlated subquery renders unqualified, and would bind to the inner table's column of the same name.
const JOB = sql.raw('"jobs"."id"');

export async function listJobs(db: Queryable, limit = 50): Promise<JobSummary[]> {
  const first = sql`(select e.created_at from events e where e.job = ${JOB} order by e.tx, e.seq limit 1)`;
  const rows = await db
    .select({
      id: jobs.id,
      title: jobs.title,
      repo: jobs.repo,
      stage: jobs.stage,
      claimedAt: sql<string>`${first}`,
      lastActivityAt: sql<string>`(select e.created_at from events e where e.job = ${JOB} order by e.tx desc, e.seq desc limit 1)`,
      costUsd: sql<number | null>`(select sum(coalesce(t.cost_usd, t.session_cost_usd)) from turns t where t.job = ${JOB})`,
    })
    .from(jobs)
    .orderBy(desc(first))
    .limit(limit);
  return rows.map((row) => ({
    id: row.id as JobId,
    title: row.title,
    repo: row.repo as RepoFullName,
    stage: row.stage,
    claimedAt: timestamp(row.claimedAt),
    lastActivityAt: timestamp(row.lastActivityAt),
    costUsd: row.costUsd === null ? null : Number(row.costUsd),
  }));
}

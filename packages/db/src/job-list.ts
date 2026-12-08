import { type HarnessId, type JobId, type JobListCursor, type JobSpend, NO_JOB_SPEND, type Period, type RepoFullName, type Source, type Stage, STAGE_GROUPS, type StageGroup } from "@factory/core";
import { and, desc, eq, gte, inArray, isNotNull, isNull, lt, type SQL, sql } from "drizzle-orm";
import type { Queryable } from "./pool";
import { jobs } from "./schema";
import { jobSpends } from "./spend";

export type ModelFilter = { kind: "default" } | { kind: "named"; model: string };

export interface JobListFilter {
  group: StageGroup | null;
  repo: RepoFullName | null;
  harness: HarnessId | null;
  model: ModelFilter | null;
  source: Source | null;
  activity: Period | null;
}

export const NO_JOB_FILTER: JobListFilter = { group: null, repo: null, harness: null, model: null, source: null, activity: null };

export interface JobListRow {
  id: JobId;
  title: string;
  repo: RepoFullName;
  harness: HarnessId;
  model: string | null;
  stage: Stage;
  archivedAt: Date | null;
  claimedAt: Date;
  lastActivityAt: Date;
  spend: JobSpend;
}

export interface JobListPage {
  rows: JobListRow[];
  next: JobListCursor | null;
}

const lastActivityAt = sql<Date>`greatest("jobs"."stage_at", (select max(coalesce(t.ended_at, t.started_at, t.requested_at)) from turns t where t.job = "jobs"."id"))`.mapWith(jobs.stageAt);

const claimedUs = sql<string>`(extract(epoch from ${jobs.claimedAt}) * 1000000)::bigint::text`;

const when = <T>(value: T | null, condition: (value: T) => SQL | undefined) => (value === null ? undefined : condition(value));

function whereOf(filter: JobListFilter, after: JobListCursor | null): SQL | undefined {
  return and(
    when(filter.group, (group) => and(inArray(jobs.stage, [...STAGE_GROUPS[group].stages]), STAGE_GROUPS[group].archived ? isNotNull(jobs.archivedAt) : isNull(jobs.archivedAt))),
    when(filter.repo, (repo) => eq(jobs.repo, repo)),
    when(filter.harness, (harness) => eq(jobs.harness, harness)),
    when(filter.model, (model) => (model.kind === "default" ? isNull(jobs.model) : eq(jobs.model, model.model))),
    when(filter.source, (source) => eq(jobs.source, source)),
    when(filter.activity, ({ from, to }) => and(gte(lastActivityAt, from), lt(lastActivityAt, to))),
    when(after, ({ claimedUs, id }) => sql`(${jobs.claimedAt}, ${jobs.id}) < (timestamptz 'epoch' + ${claimedUs}::bigint * interval '1 microsecond', ${id})`),
  );
}

interface JobListPageQuery {
  filter: JobListFilter;
  after: JobListCursor | null;
  limit: number;
}

export const jobListQuery = (db: Queryable, { filter, after, limit }: JobListPageQuery) =>
  db
    .select({
      id: sql<JobId>`${jobs.id}`,
      title: jobs.title,
      repo: sql<RepoFullName>`${jobs.repo}`,
      harness: jobs.harness,
      model: jobs.model,
      stage: jobs.stage,
      archivedAt: jobs.archivedAt,
      attempt: jobs.attempt,
      claimedAt: jobs.claimedAt,
      claimedUs,
      lastActivityAt,
    })
    .from(jobs)
    .where(whereOf(filter, after))
    .orderBy(desc(jobs.claimedAt), desc(jobs.id))
    .limit(limit + 1);

export async function listJobs(db: Queryable, query: JobListPageQuery): Promise<JobListPage> {
  const found = await jobListQuery(db, query);
  const page = found.slice(0, query.limit);
  const spends = await jobSpends(db, page);
  const last = page.at(-1);
  return {
    rows: page.map((r) => ({ id: r.id, title: r.title, repo: r.repo, harness: r.harness, model: r.model, stage: r.stage, archivedAt: r.archivedAt, claimedAt: r.claimedAt, lastActivityAt: r.lastActivityAt, spend: spends.get(r.id) ?? NO_JOB_SPEND })),
    next: found.length > query.limit && last ? { claimedUs: last.claimedUs, id: last.id } : null,
  };
}

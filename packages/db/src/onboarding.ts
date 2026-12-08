import { generationOf, JobId, type OnboardingJobView, RepoFullName } from "@factory/core";
import { and, eq } from "drizzle-orm";
import type { Queryable } from "./pool";
import { jobs } from "./schema";

const COLUMNS = { id: jobs.id, repo: jobs.repo, stage: jobs.stage, stageAt: jobs.stageAt, attempt: jobs.attempt, prNumber: jobs.prNumber, prUrl: jobs.prUrl };
type Row = { id: string; repo: string; stage: OnboardingJobView["stage"]; stageAt: Date; attempt: number; prNumber: number | null; prUrl: string | null };

const viewOf = (row: Row): OnboardingJobView => ({
  id: JobId.parse(row.id),
  stage: row.stage,
  stageAt: row.stageAt,
  attempt: row.attempt,
  pr: row.prNumber !== null && row.prUrl !== null ? { number: row.prNumber, url: row.prUrl } : null,
});

const generationOfRow = (row: Row) => generationOf(JobId.parse(row.id));
const newest = (rows: Row[]): Row | null => rows.toSorted((a, b) => generationOfRow(b) - generationOfRow(a))[0] ?? null;

/** Each repo's newest-generation onboarding job. */
export async function listOnboardingJobs(db: Queryable): Promise<Map<RepoFullName, OnboardingJobView>> {
  const rows = await db.select(COLUMNS).from(jobs).where(eq(jobs.source, "onboarding"));
  const repos = new Set(rows.map((row) => RepoFullName.parse(row.repo)));
  return new Map([...repos].map((repo) => [repo, viewOf(newest(rows.filter((row) => row.repo === repo))!)]));
}

/** The repo's newest merged onboarding generation and when its merge was recorded. */
export async function lastMergedOnboarding(db: Queryable, repo: RepoFullName): Promise<{ generation: number; mergedAt: Date } | null> {
  const rows = await db.select(COLUMNS).from(jobs).where(and(eq(jobs.source, "onboarding"), eq(jobs.repo, repo), eq(jobs.stage, "merged")));
  const row = newest(rows);
  return row ? { generation: generationOfRow(row), mergedAt: row.stageAt } : null;
}

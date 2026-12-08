import { generationOf, JobId, type NewestOnboarding, type OnboardingJobView, RepoFullName } from "@factory/core";
import { and, eq } from "drizzle-orm";
import type { Queryable } from "./pool";
import { jobs } from "./schema";

const isOnboarding = eq(jobs.source, "onboarding");

function newestByRepo<R extends { id: string; repo: string }>(rows: readonly R[]): Map<RepoFullName, R & { id: JobId }> {
  const newest = new Map<RepoFullName, R & { id: JobId }>();
  for (const row of rows) {
    const id = JobId.parse(row.id);
    const repo = RepoFullName.parse(row.repo);
    const kept = newest.get(repo);
    if (!kept || generationOf(id) > generationOf(kept.id)) newest.set(repo, { ...row, id });
  }
  return newest;
}

export async function newestOnboardingJobs(db: Queryable): Promise<Map<RepoFullName, OnboardingJobView>> {
  const rows = await db
    .select({ id: jobs.id, repo: jobs.repo, stage: jobs.stage, stageAt: jobs.stageAt, attempt: jobs.attempt, prNumber: jobs.prNumber, prUrl: jobs.prUrl })
    .from(jobs)
    .where(isOnboarding);
  const views = new Map<RepoFullName, OnboardingJobView>();
  for (const [repo, row] of newestByRepo(rows)) {
    const pr = row.prNumber !== null && row.prUrl !== null ? { number: row.prNumber, url: row.prUrl } : null;
    views.set(repo, { id: row.id, stage: row.stage, stageAt: row.stageAt, attempt: row.attempt, pr });
  }
  return views;
}

export async function newestOnboardingJob(db: Queryable, repo: RepoFullName): Promise<NewestOnboarding | null> {
  const rows = await db.select({ id: jobs.id, repo: jobs.repo, stage: jobs.stage, stageAt: jobs.stageAt, attempt: jobs.attempt }).from(jobs).where(and(isOnboarding, eq(jobs.repo, repo)));
  const row = newestByRepo(rows).get(repo);
  return row ? { id: row.id, stage: row.stage, stageAt: row.stageAt, attempt: row.attempt } : null;
}

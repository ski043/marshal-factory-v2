import { generationOf, JobId, type NewestOnboarding, type OnboardingJobView, RepoFullName } from "@factory/core";
import { and, eq, type SQL, sql } from "drizzle-orm";
import type { Queryable } from "./pool";
import { stopReasonOf } from "./retention";
import { jobs, prunedJobs } from "./schema";

type OnboardingRow = Omit<OnboardingJobView, "id"> & { id: string; repo: string };

/** Live and pruned generations both count, so a pruned generation never reads as "never onboarded" and its number is never filed again. */
async function onboardingRows(db: Queryable, repo?: RepoFullName): Promise<OnboardingRow[]> {
  const live: SQL[] = [eq(jobs.source, "onboarding")];
  const pruned: SQL[] = [eq(prunedJobs.source, "onboarding")];
  if (repo) {
    live.push(eq(jobs.repo, repo));
    pruned.push(eq(prunedJobs.repo, repo));
  }
  const [liveRows, prunedRows] = await Promise.all([
    db
      .select({ id: jobs.id, repo: jobs.repo, stage: jobs.stage, stageAt: jobs.stageAt, attempt: jobs.attempt, stopReason: stopReasonOf(sql`${jobs.id}`, sql`${jobs.attempt}`), prNumber: jobs.prNumber, prUrl: jobs.prUrl })
      .from(jobs)
      .where(and(...live)),
    db.select({ id: prunedJobs.id, repo: prunedJobs.repo, stage: prunedJobs.stage, stageAt: prunedJobs.finishedAt, attempt: prunedJobs.attempts, stopReason: prunedJobs.stopReason, prNumber: prunedJobs.prNumber, prUrl: prunedJobs.prUrl }).from(prunedJobs).where(and(...pruned)),
  ]);
  const view = (pruned: boolean) => ({ prNumber, prUrl, ...row }: (typeof liveRows)[number]): OnboardingRow => ({ ...row, pr: prNumber !== null && prUrl !== null ? { number: prNumber, url: prUrl } : null, pruned });
  return [...liveRows.map(view(false)), ...prunedRows.map(view(true))];
}

function newestByRepo(rows: readonly OnboardingRow[]): Map<RepoFullName, OnboardingJobView> {
  const newest = new Map<RepoFullName, OnboardingJobView>();
  for (const { repo, ...row } of rows) {
    const id = JobId.parse(row.id);
    const key = RepoFullName.parse(repo);
    const kept = newest.get(key);
    if (!kept || generationOf(id) > generationOf(kept.id)) newest.set(key, { ...row, id });
  }
  return newest;
}

export async function newestOnboardingJobs(db: Queryable): Promise<Map<RepoFullName, OnboardingJobView>> {
  return newestByRepo(await onboardingRows(db));
}

export async function newestOnboardingJob(db: Queryable, repo: RepoFullName): Promise<NewestOnboarding | null> {
  return newestByRepo(await onboardingRows(db, repo)).get(repo) ?? null;
}

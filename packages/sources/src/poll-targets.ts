import { type ExternalSource, type JobId, sourceRefOf } from "@factory/core";
import { listRepos, type Queryable, questionOf, schema } from "@factory/db";
import { eq } from "drizzle-orm";
import type { PollTargets } from "./link";

export async function pollTargets(db: Queryable, source: ExternalSource): Promise<PollTargets> {
  const repos = (await listRepos(db)).filter((r) => r.enabled).map((r) => r.fullName);
  const rows = await db
    .select({ id: schema.jobs.id, stage: schema.jobs.stage, stageAt: schema.jobs.stageAt, question: schema.jobs.question, stopRequestedAt: schema.jobs.stopRequestedAt })
    .from(schema.jobs)
    .where(eq(schema.jobs.source, source));
  const pruned = await db.select({ id: schema.prunedJobs.id }).from(schema.prunedJobs).where(eq(schema.prunedJobs.source, source));
  const known = new Set<JobId>(pruned.map((row) => row.id as JobId));
  const open: PollTargets["open"] = [];
  const failed: PollTargets["failed"] = [];
  for (const row of rows) {
    const job = row.id as JobId;
    const ref = sourceRefOf(job);
    if (!ref) continue;
    known.add(job);
    if (row.stage === "failed") failed.push({ job, ref, endedAt: row.stopRequestedAt ?? row.stageAt });
    if (row.stage === "failed" || row.stage === "merged" || row.stopRequestedAt) continue;
    open.push({ job, ref, askedAt: row.stage === "waiting" ? (questionOf(row.question)?.askedAt ?? null) : null });
  }
  return { repos, known, open, failed };
}

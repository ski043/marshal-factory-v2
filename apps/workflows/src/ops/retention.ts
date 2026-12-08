import type { RetentionPolicy } from "@factory/core";
import { type Db, loadRetentionCursor, pruneDeliveries, retainJob, retentionCandidates, type RetentionOutcome, saveRetentionCursor } from "@factory/db";
import { z } from "zod";

export const RetentionInput = z.strictObject({ at: z.iso.datetime({ offset: true }) });
export type RetentionInput = z.infer<typeof RetentionInput>;

export const RETENTION_BATCH = { acted: 50, examined: 500, deliveries: 5_000 } as const;

export interface RetentionDeps {
  db: Db;
  policy: RetentionPolicy;
  log: (msg: string, fields?: Record<string, unknown>) => void;
}

export interface RetentionRun {
  jobs: Partial<Record<RetentionOutcome, number>>;
  failed: number;
  deliveries: number;
}

export async function retention(deps: RetentionDeps, input: RetentionInput): Promise<RetentionRun> {
  const now = new Date(input.at);
  const run: RetentionRun = { jobs: {}, failed: 0, deliveries: 0 };
  let acted = 0;
  let examined = 0;
  const room = () => acted < RETENTION_BATCH.acted && examined < RETENTION_BATCH.examined;
  let after = await loadRetentionCursor(deps.db);
  for (;;) {
    const page = await retentionCandidates(deps.db, now, deps.policy, RETENTION_BATCH.acted, after);
    let next = 0;
    for (; next < page.length && room(); next++) {
      const candidate = page[next]!;
      examined++;
      try {
        const outcome = await retainJob(deps.db, candidate.job, now, deps.policy);
        run.jobs[outcome] = (run.jobs[outcome] ?? 0) + 1;
        if (outcome === "archived" || outcome === "pruned") acted++;
      } catch (error) {
        run.failed++;
        deps.log("retention failed for a job", { job: candidate.job, error: error instanceof Error ? error.message : String(error) });
      }
      after = candidate;
    }
    if (next === page.length && page.length < RETENTION_BATCH.acted) {
      after = null;
      break;
    }
    if (!room()) break;
  }
  await saveRetentionCursor(deps.db, after);
  run.deliveries = await pruneDeliveries(deps.db, new Date(now.getTime() - deps.policy.pruneAfterMs), RETENTION_BATCH.deliveries);
  deps.log("retention ran", { ...run });
  if (run.failed > 0) throw new Error(`retention failed for ${run.failed} of ${examined} jobs; a later run tries them again`);
  return run;
}

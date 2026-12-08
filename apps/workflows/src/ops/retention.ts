import type { RetentionPolicy } from "@factory/core";
import { type Db, pruneDeliveries, retainJob, retentionCandidates, type RetentionCursor, type RetentionOutcome } from "@factory/db";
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
  for (let after: RetentionCursor | null = null; acted < RETENTION_BATCH.acted && examined < RETENTION_BATCH.examined; ) {
    const page = await retentionCandidates(deps.db, now, deps.policy, RETENTION_BATCH.acted, after);
    for (const { job } of page) {
      if (acted >= RETENTION_BATCH.acted || examined >= RETENTION_BATCH.examined) break;
      examined++;
      try {
        const outcome = await retainJob(deps.db, job, now, deps.policy);
        run.jobs[outcome] = (run.jobs[outcome] ?? 0) + 1;
        if (outcome === "archived" || outcome === "pruned") acted++;
      } catch (error) {
        run.failed++;
        deps.log("retention failed for a job", { job, error: error instanceof Error ? error.message : String(error) });
      }
    }
    after = page.at(-1) ?? null;
    if (page.length < RETENTION_BATCH.acted) break;
  }
  run.deliveries = await pruneDeliveries(deps.db, new Date(now.getTime() - deps.policy.pruneAfterMs), RETENTION_BATCH.deliveries);
  deps.log("retention ran", { ...run });
  if (run.failed > 0) throw new Error(`retention failed for ${run.failed} of ${examined} jobs; the next hour tries them again`);
  return run;
}

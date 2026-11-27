import { AttemptNumber, type BaseSnapshotBuildId, JobId, type SandboxOwner, SWEEP } from "@factory/core";
import { and, eq, inArray } from "drizzle-orm";
import { sandboxNameOf } from "./jobs";
import type { Queryable } from "./pool";
import { attempts, baseSnapshots, jobs } from "./schema";

export async function sandboxOwners(db: Queryable, names: readonly string[]): Promise<Map<string, SandboxOwner>> {
  const owners = new Map<string, SandboxOwner>(names.map((name) => [name, { kind: "none" }]));
  if (names.some((name) => name.startsWith(SWEEP.jobPrefix))) {
    const rows = await db
      .select({ id: jobs.id, attempt: jobs.attempt, stage: jobs.stage, attached: attempts.sandboxId })
      .from(jobs)
      .leftJoin(attempts, and(eq(attempts.job, jobs.id), eq(attempts.n, jobs.attempt)));
    for (const job of rows) {
      for (let n = 1; n <= job.attempt; n++) {
        const name = sandboxNameOf(JobId.parse(job.id), AttemptNumber.parse(n));
        if (!owners.has(name)) continue;
        owners.set(name, n === job.attempt ? { kind: "attempt", current: true, attached: job.attached, terminal: job.stage === "failed" || job.stage === "merged" } : { kind: "attempt", current: false });
      }
    }
  }
  const builds = names.filter((name) => name.startsWith(SWEEP.buildPrefix));
  if (builds.length > 0) {
    for (const row of await db.select({ id: baseSnapshots.id, status: baseSnapshots.status }).from(baseSnapshots).where(inArray(baseSnapshots.id, builds as BaseSnapshotBuildId[]))) {
      owners.set(row.id, { kind: "build", building: row.status === "building" });
    }
  }
  return owners;
}

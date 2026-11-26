import { AttemptNumber, type BaseSnapshotBuildId, JobId, type SandboxOwner, SWEEP } from "@factory/core";
import { inArray } from "drizzle-orm";
import { sandboxNameOf } from "./jobs";
import type { Queryable } from "./pool";
import { baseSnapshots, jobs } from "./schema";

/** The row each sandbox name points at. A job names its sandbox after the job and attempt, a build after its row id. */
export async function sandboxOwners(db: Queryable, names: readonly string[]): Promise<Map<string, SandboxOwner>> {
  const owners = new Map<string, SandboxOwner>(names.map((name) => [name, { kind: "none" }]));
  if (names.some((name) => name.startsWith(SWEEP.jobPrefix))) {
    for (const job of await db.select({ id: jobs.id, attempt: jobs.attempt }).from(jobs)) {
      for (let n = 1; n <= job.attempt; n++) {
        const name = sandboxNameOf(JobId.parse(job.id), AttemptNumber.parse(n));
        if (owners.has(name)) owners.set(name, { kind: "attempt", current: n === job.attempt });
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

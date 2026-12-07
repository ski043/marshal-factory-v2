import { AttemptNumber, type BaseSnapshotBuildId, JobId, type SandboxOwner, SWEEP, type WarmSnapshotBuildId } from "@factory/core";
import { eq, inArray } from "drizzle-orm";
import { checksOwners } from "./checks";
import { sandboxNameOf } from "./jobs";
import type { Queryable } from "./pool";
import { attempts, baseSnapshots, jobs, warmSnapshots } from "./schema";

export async function sandboxOwners(db: Queryable, names: readonly string[]): Promise<Map<string, SandboxOwner>> {
  const owners = new Map<string, SandboxOwner>(names.map((name) => [name, { kind: "none" }]));
  if (names.some((name) => name.startsWith(SWEEP.jobPrefix))) {
    const rows = await db
      .select({ id: jobs.id, current: jobs.attempt, stage: jobs.stage, n: attempts.n, attached: attempts.sandboxId, keepUntil: attempts.keepUntil })
      .from(jobs)
      .innerJoin(attempts, eq(attempts.job, jobs.id));
    for (const row of rows) {
      const name = sandboxNameOf(JobId.parse(row.id), AttemptNumber.parse(row.n));
      if (!owners.has(name)) continue;
      owners.set(
        name,
        row.n === row.current ? { kind: "attempt", current: true, attached: row.attached, terminal: row.stage === "failed" || row.stage === "merged" } : { kind: "attempt", current: false, keepUntil: row.keepUntil },
      );
    }
  }
  const builds = names.filter((name) => name.startsWith(SWEEP.buildPrefix));
  if (builds.length > 0) {
    for (const row of await db.select({ id: baseSnapshots.id, status: baseSnapshots.status }).from(baseSnapshots).where(inArray(baseSnapshots.id, builds as BaseSnapshotBuildId[]))) {
      owners.set(row.id, { kind: "build", building: row.status === "building" });
    }
  }
  const warmBuilds = names.filter((name) => name.startsWith(SWEEP.warmBuildPrefix));
  if (warmBuilds.length > 0) {
    for (const row of await db.select({ id: warmSnapshots.id, status: warmSnapshots.status }).from(warmSnapshots).where(inArray(warmSnapshots.id, warmBuilds as WarmSnapshotBuildId[]))) {
      owners.set(row.id, { kind: "build", building: row.status === "building" });
    }
  }
  for (const [name, owner] of await checksOwners(db, names.filter((name) => name.startsWith(SWEEP.checksPrefix)))) owners.set(name, owner);
  return owners;
}

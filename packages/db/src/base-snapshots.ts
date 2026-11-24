import { BaseSnapshotBuildId, type ProvisionHash, type SandboxGroupId, type SandboxId, type SnapshotId } from "@factory/core";
import { and, desc, eq, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import type { Queryable } from "./pool";
import { baseSnapshots } from "./schema";

interface BuildBase {
  id: BaseSnapshotBuildId;
  provisionHash: ProvisionHash;
  startedAt: Date;
}

/** A base snapshot build as its status allows it to be; the table's check constraints enforce the same shape. */
export type BaseSnapshotBuild =
  | (BuildBase & { status: "building"; sandboxId: SandboxId | null; sandboxGroupId: SandboxGroupId | null })
  | (BuildBase & { status: "ready"; sandboxId: SandboxId | null; sandboxGroupId: SandboxGroupId; snapshotId: SnapshotId; finishedAt: Date })
  | (BuildBase & { status: "failed"; sandboxId: SandboxId | null; sandboxGroupId: SandboxGroupId | null; error: string; finishedAt: Date });

export type ReadyBaseSnapshot = Extract<BaseSnapshotBuild, { status: "ready" }>;

const ERROR_MAX = 4_000;

type Row = typeof baseSnapshots.$inferSelect;

function toBuild(row: Row): BaseSnapshotBuild {
  const base = { id: row.id, provisionHash: row.provisionHash, startedAt: row.startedAt, sandboxId: row.sandboxId };
  switch (row.status) {
    case "building":
      return { ...base, status: "building", sandboxGroupId: row.sandboxGroupId };
    case "ready":
      if (!row.snapshotId || !row.sandboxGroupId || !row.finishedAt) throw new Error(`base snapshot ${row.id} is ready without a snapshot`);
      return { ...base, status: "ready", sandboxGroupId: row.sandboxGroupId, snapshotId: row.snapshotId, finishedAt: row.finishedAt };
    case "failed":
      if (row.error === null || !row.finishedAt) throw new Error(`base snapshot ${row.id} failed without an error`);
      return { ...base, status: "failed", sandboxGroupId: row.sandboxGroupId, error: row.error, finishedAt: row.finishedAt };
  }
}

function settled(row: Row | undefined, id: BaseSnapshotBuildId): BaseSnapshotBuild {
  if (!row) throw new Error(`base snapshot build ${id} is not building`);
  return toBuild(row);
}

export async function getBaseSnapshotBuild(db: Queryable, id: BaseSnapshotBuildId): Promise<BaseSnapshotBuild | null> {
  const [row] = await db.select().from(baseSnapshots).where(eq(baseSnapshots.id, id));
  return row ? toBuild(row) : null;
}

/** The newest ready base snapshot built from `provisionHash`. */
export async function readyBaseSnapshot(db: Queryable, provisionHash: ProvisionHash): Promise<ReadyBaseSnapshot | null> {
  const [row] = await db
    .select()
    .from(baseSnapshots)
    .where(and(eq(baseSnapshots.provisionHash, provisionHash), eq(baseSnapshots.status, "ready")))
    .orderBy(desc(baseSnapshots.finishedAt))
    .limit(1);
  if (!row) return null;
  const build = toBuild(row);
  return build.status === "ready" ? build : null;
}

export async function reserveBaseSnapshotBuild(db: Queryable, provisionHash: ProvisionHash): Promise<BaseSnapshotBuildId> {
  const id = BaseSnapshotBuildId.parse(`base_${randomUUID()}`);
  await db.insert(baseSnapshots).values({ id, provisionHash });
  return id;
}

const building = (id: BaseSnapshotBuildId) => and(eq(baseSnapshots.id, id), eq(baseSnapshots.status, "building"));

export async function recordBuilderSandbox(db: Queryable, id: BaseSnapshotBuildId, sandbox: { id: SandboxId; groupId: SandboxGroupId }): Promise<void> {
  const [row] = await db.update(baseSnapshots).set({ sandboxId: sandbox.id, sandboxGroupId: sandbox.groupId }).where(building(id)).returning();
  settled(row, id);
}

export async function markBaseSnapshotReady(db: Queryable, id: BaseSnapshotBuildId, snapshotId: SnapshotId): Promise<ReadyBaseSnapshot> {
  const [row] = await db.update(baseSnapshots).set({ status: "ready", snapshotId, finishedAt: sql`now()` }).where(building(id)).returning();
  const build = settled(row, id);
  if (build.status !== "ready") throw new Error(`base snapshot build ${id} is ${build.status}`);
  return build;
}

export async function markBaseSnapshotFailed(db: Queryable, id: BaseSnapshotBuildId, error: string): Promise<void> {
  const [row] = await db
    .update(baseSnapshots)
    .set({ status: "failed", error: error.slice(0, ERROR_MAX), finishedAt: sql`now()` })
    .where(building(id))
    .returning();
  settled(row, id);
}

/** The store `buildBaseSnapshot` in `@factory/sandbox` takes. */
export function baseSnapshotStore(db: Queryable) {
  return {
    findReady: (provisionHash: ProvisionHash) => readyBaseSnapshot(db, provisionHash),
    reserve: (provisionHash: ProvisionHash) => reserveBaseSnapshotBuild(db, provisionHash),
    recordSandbox: (id: BaseSnapshotBuildId, sandbox: { id: SandboxId; groupId: SandboxGroupId }) => recordBuilderSandbox(db, id, sandbox),
    markReady: (id: BaseSnapshotBuildId, snapshotId: SnapshotId) => markBaseSnapshotReady(db, id, snapshotId),
    markFailed: (id: BaseSnapshotBuildId, error: string) => markBaseSnapshotFailed(db, id, error),
  };
}

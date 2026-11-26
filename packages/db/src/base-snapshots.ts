import { BaseSnapshotBuildId, type ProvisionHash, type SandboxGroupId, type SandboxId, type SnapshotId } from "@factory/core";
import { and, desc, eq, sql } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import { randomUUID } from "node:crypto";
import type { Database, Queryable } from "./pool";
import { baseSnapshots } from "./schema";

interface BuildBase {
  id: BaseSnapshotBuildId;
  provisionHash: ProvisionHash;
  startedAt: Date;
}

export type BaseSnapshotBuild =
  | (BuildBase & { status: "building"; sandboxId: SandboxId | null; sandboxGroupId: SandboxGroupId; leaseOwner: string; heartbeatAt: Date })
  | (BuildBase & { status: "ready"; sandboxId: SandboxId | null; sandboxGroupId: SandboxGroupId; snapshotId: SnapshotId; finishedAt: Date })
  | (BuildBase & { status: "failed"; sandboxId: SandboxId | null; sandboxGroupId: SandboxGroupId | null; error: string; finishedAt: Date })
  | (BuildBase & { status: "gone"; sandboxId: SandboxId | null; sandboxGroupId: SandboxGroupId; snapshotId: SnapshotId; finishedAt: Date; retiredAt: Date });

export type ReadyBaseSnapshot = Extract<BaseSnapshotBuild, { status: "ready" }>;

const ERROR_MAX = 4_000;

type Row = typeof baseSnapshots.$inferSelect;

function toBuild(row: Row): BaseSnapshotBuild {
  const base = { id: row.id, provisionHash: row.provisionHash, startedAt: row.startedAt, sandboxId: row.sandboxId };
  switch (row.status) {
    case "building":
      if (!row.sandboxGroupId || row.leaseOwner === null || !row.heartbeatAt) throw new Error(`base snapshot ${row.id} is building without a lease`);
      return { ...base, status: "building", sandboxGroupId: row.sandboxGroupId, leaseOwner: row.leaseOwner, heartbeatAt: row.heartbeatAt };
    case "ready":
      if (!row.snapshotId || !row.sandboxGroupId || !row.finishedAt) throw new Error(`base snapshot ${row.id} is ready without a snapshot`);
      return { ...base, status: "ready", sandboxGroupId: row.sandboxGroupId, snapshotId: row.snapshotId, finishedAt: row.finishedAt };
    case "failed":
      if (row.error === null || !row.finishedAt) throw new Error(`base snapshot ${row.id} failed without an error`);
      return { ...base, status: "failed", sandboxGroupId: row.sandboxGroupId, error: row.error, finishedAt: row.finishedAt };
    case "gone":
      if (!row.snapshotId || !row.sandboxGroupId || !row.finishedAt || !row.retiredAt) throw new Error(`base snapshot ${row.id} is gone without its snapshot`);
      return { ...base, status: "gone", sandboxGroupId: row.sandboxGroupId, snapshotId: row.snapshotId, finishedAt: row.finishedAt, retiredAt: row.retiredAt };
  }
}

export async function getBaseSnapshotBuild(db: Queryable, id: BaseSnapshotBuildId): Promise<BaseSnapshotBuild | null> {
  const [row] = await db.select().from(baseSnapshots).where(eq(baseSnapshots.id, id));
  return row ? toBuild(row) : null;
}

export async function readyBaseSnapshot(db: Queryable, provisionHash: ProvisionHash, sandboxGroupId: SandboxGroupId): Promise<ReadyBaseSnapshot | null> {
  const [row] = await db
    .select()
    .from(baseSnapshots)
    .where(and(eq(baseSnapshots.provisionHash, provisionHash), eq(baseSnapshots.sandboxGroupId, sandboxGroupId), eq(baseSnapshots.status, "ready")))
    .orderBy(desc(baseSnapshots.finishedAt))
    .limit(1);
  if (!row) return null;
  const build = toBuild(row);
  return build.status === "ready" ? build : null;
}

/** The right to settle one building row, held by the task run whose id is `owner` while its heartbeat stays fresh. */
export interface BuildLease {
  id: BaseSnapshotBuildId;
  owner: string;
}

export type BuildClaim =
  | { kind: "claimed"; lease: BuildLease; adopted: boolean }
  | { kind: "busy"; build: Extract<BaseSnapshotBuild, { status: "building" }> };

export class LeaseLost extends Error {
  constructor(readonly id: BaseSnapshotBuildId) {
    super(`base snapshot build ${id} lost its lease`);
  }
}

const buildingFor = (provisionHash: ProvisionHash, sandboxGroupId: SandboxGroupId) =>
  and(eq(baseSnapshots.provisionHash, provisionHash), eq(baseSnapshots.sandboxGroupId, sandboxGroupId), eq(baseSnapshots.status, "building"));

/**
 * Inserts the one building row for this hash and group, or adopts it when an earlier attempt of the same run left it.
 * The unique index `base_snapshots_one_building` makes any other run's claim come back busy.
 */
export async function claimBaseSnapshotBuild(db: Queryable, provisionHash: ProvisionHash, sandboxGroupId: SandboxGroupId, owner: string): Promise<BuildClaim> {
  for (;;) {
    const id = BaseSnapshotBuildId.parse(`base_${randomUUID()}`);
    const [inserted] = await db
      .insert(baseSnapshots)
      .values({ id, provisionHash, sandboxGroupId, leaseOwner: owner, heartbeatAt: sql`now()` })
      .onConflictDoNothing({ target: [baseSnapshots.provisionHash, baseSnapshots.sandboxGroupId], where: sql`${baseSnapshots.status} = 'building'` })
      .returning({ id: baseSnapshots.id });
    if (inserted) return { kind: "claimed", lease: { id: inserted.id, owner }, adopted: false };
    const [held] = await db.select().from(baseSnapshots).where(buildingFor(provisionHash, sandboxGroupId));
    if (!held) continue;
    const build = toBuild(held);
    if (build.status !== "building") continue;
    if (build.leaseOwner === owner) return { kind: "claimed", lease: { id: build.id, owner }, adopted: true };
    return { kind: "busy", build };
  }
}

const leased = (lease: BuildLease) => and(eq(baseSnapshots.id, lease.id), eq(baseSnapshots.status, "building"), eq(baseSnapshots.leaseOwner, lease.owner));

export async function heartbeatBaseSnapshotBuild(db: Queryable, lease: BuildLease): Promise<"held" | "lost"> {
  const rows = await db.update(baseSnapshots).set({ heartbeatAt: sql`now()` }).where(leased(lease)).returning({ id: baseSnapshots.id });
  return rows.length === 1 ? "held" : "lost";
}

/** Fails the building row for this hash and group when its heartbeat is older than `staleMs`, judged by the database clock. */
export async function abandonStaleBaseSnapshotBuild(db: Queryable, provisionHash: ProvisionHash, sandboxGroupId: SandboxGroupId, staleMs: number): Promise<BaseSnapshotBuild | null> {
  const [row] = await db
    .update(baseSnapshots)
    .set({ status: "failed", error: `abandoned stale: no heartbeat for ${staleMs} ms`, finishedAt: sql`now()` })
    .where(and(buildingFor(provisionHash, sandboxGroupId), sql`${baseSnapshots.heartbeatAt} < now() - make_interval(secs => ${staleMs / 1_000})`))
    .returning();
  return row ? toBuild(row) : null;
}

async function writeLeased(db: Queryable, lease: BuildLease, set: PgUpdateSetSource<typeof baseSnapshots>): Promise<BaseSnapshotBuild> {
  const [row] = await db.update(baseSnapshots).set(set).where(leased(lease)).returning();
  if (!row) throw new LeaseLost(lease.id);
  return toBuild(row);
}

export async function recordBuilderSandbox(db: Queryable, lease: BuildLease, sandbox: { id: SandboxId; groupId: SandboxGroupId }): Promise<void> {
  await writeLeased(db, lease, { sandboxId: sandbox.id, sandboxGroupId: sandbox.groupId });
}

export async function markBaseSnapshotReady(db: Queryable, lease: BuildLease, snapshotId: SnapshotId): Promise<ReadyBaseSnapshot> {
  const build = await writeLeased(db, lease, { status: "ready", snapshotId, finishedAt: sql`now()` });
  if (build.status !== "ready") throw new Error(`base snapshot build ${lease.id} is ${build.status}`);
  return build;
}

export async function markBaseSnapshotFailed(db: Queryable, lease: BuildLease, error: string): Promise<void> {
  await writeLeased(db, lease, { status: "failed", error: error.slice(0, ERROR_MAX), finishedAt: sql`now()` });
}

/** False when the row was no longer ready, for example because another run retired it first. */
export async function retireBaseSnapshot(db: Queryable, id: BaseSnapshotBuildId): Promise<boolean> {
  const rows = await db
    .update(baseSnapshots)
    .set({ status: "gone", retiredAt: sql`now()` })
    .where(and(eq(baseSnapshots.id, id), eq(baseSnapshots.status, "ready")))
    .returning({ id: baseSnapshots.id });
  return rows.length === 1;
}

export function baseSnapshotStore(database: Database) {
  const { db } = database;
  return {
    findReady: (provisionHash: ProvisionHash, sandboxGroupId: SandboxGroupId) => readyBaseSnapshot(db, provisionHash, sandboxGroupId),
    claim: (provisionHash: ProvisionHash, sandboxGroupId: SandboxGroupId, owner: string) => claimBaseSnapshotBuild(db, provisionHash, sandboxGroupId, owner),
    heartbeat: (lease: BuildLease) => heartbeatBaseSnapshotBuild(db, lease),
    abandonStale: (provisionHash: ProvisionHash, sandboxGroupId: SandboxGroupId, staleMs: number) => abandonStaleBaseSnapshotBuild(db, provisionHash, sandboxGroupId, staleMs),
    recordSandbox: (lease: BuildLease, sandbox: { id: SandboxId; groupId: SandboxGroupId }) => recordBuilderSandbox(db, lease, sandbox),
    markReady: (lease: BuildLease, snapshotId: SnapshotId) => markBaseSnapshotReady(db, lease, snapshotId),
    markFailed: (lease: BuildLease, error: string) => markBaseSnapshotFailed(db, lease, error),
    retire: (id: BaseSnapshotBuildId) => retireBaseSnapshot(db, id),
  };
}

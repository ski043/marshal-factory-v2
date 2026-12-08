import { type SnapshotBuildState, type SnapshotBuildStatus, BaseSnapshotBuildId, snapshotBuildState, type ProvisionHash, type SandboxGroupId, type SandboxId, type SnapshotId } from "@factory/core";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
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

const newestFirst = [desc(baseSnapshots.startedAt), desc(baseSnapshots.id)];

export async function baseSnapshotStatuses(db: Queryable, provisionHash: ProvisionHash, sandboxGroupId: SandboxGroupId | null): Promise<SnapshotBuildStatus[]> {
  const group = sandboxGroupId === null ? isNull(baseSnapshots.sandboxGroupId) : eq(baseSnapshots.sandboxGroupId, sandboxGroupId);
  const rows = await db.select({ status: baseSnapshots.status }).from(baseSnapshots).where(and(eq(baseSnapshots.provisionHash, provisionHash), group)).orderBy(...newestFirst);
  return rows.map((row) => row.status);
}

export interface BaseSnapshotOverview {
  state: SnapshotBuildState;
  newest: BaseSnapshotBuild;
}

export async function newestBaseSnapshotOverview(db: Queryable): Promise<BaseSnapshotOverview | null> {
  const [row] = await db.select().from(baseSnapshots).orderBy(...newestFirst).limit(1);
  if (!row) return null;
  return { state: snapshotBuildState(await baseSnapshotStatuses(db, row.provisionHash, row.sandboxGroupId)), newest: toBuild(row) };
}

export interface BuildLease {
  id: BaseSnapshotBuildId;
  owner: string;
}

export type BuildClaim =
  | { kind: "claimed"; lease: BuildLease; adopted: boolean }
  | { kind: "busy"; build: Extract<BaseSnapshotBuild, { status: "building" }> }
  | { kind: "settled" };

export class LeaseLost extends Error {
  constructor(readonly id: string) {
    super(`snapshot build ${id} lost its lease`);
  }
}

const buildingFor = (provisionHash: ProvisionHash, sandboxGroupId: SandboxGroupId) =>
  and(eq(baseSnapshots.provisionHash, provisionHash), eq(baseSnapshots.sandboxGroupId, sandboxGroupId), eq(baseSnapshots.status, "building"));

export async function claimBaseSnapshotBuild(db: Queryable, provisionHash: ProvisionHash, sandboxGroupId: SandboxGroupId, owner: string): Promise<BuildClaim> {
  const id = BaseSnapshotBuildId.parse(`base_${randomUUID()}`);
  const readyExists = sql`exists (select 1 from base_snapshots where provision_hash = ${provisionHash} and sandbox_group_id = ${sandboxGroupId} and status = 'ready')`;
  const inserted = await db.transaction(async (tx) => {
    const { rows } = await tx.execute(sql`
      insert into base_snapshots (id, provision_hash, sandbox_group_id, lease_owner, heartbeat_at)
      select ${id}, ${provisionHash}, ${sandboxGroupId}, ${owner}, now()
      where not ${readyExists}
      on conflict (provision_hash, sandbox_group_id) where status = 'building' do nothing
      returning id`);
    if (rows.length === 0) return false;
    // The insert checks for a ready row in the snapshot its statement started with. When the building row it waited on
    // commits to ready, the insert goes through, so only a new statement sees that the key is already built.
    const { rows: raced } = await tx.execute(sql`delete from base_snapshots where id = ${id} and ${readyExists} returning id`);
    return raced.length === 0;
  });
  if (inserted) return { kind: "claimed", lease: { id, owner }, adopted: false };
  const [held] = await db.select().from(baseSnapshots).where(buildingFor(provisionHash, sandboxGroupId));
  const build = held ? toBuild(held) : null;
  if (build?.status !== "building") return { kind: "settled" };
  if (build.leaseOwner === owner) {
    const lease = { id: build.id, owner };
    return (await heartbeatBaseSnapshotBuild(db, lease)) === "held" ? { kind: "claimed", lease, adopted: true } : { kind: "settled" };
  }
  return { kind: "busy", build };
}

const leased = (lease: BuildLease) => and(eq(baseSnapshots.id, lease.id), eq(baseSnapshots.status, "building"), eq(baseSnapshots.leaseOwner, lease.owner));

export async function heartbeatBaseSnapshotBuild(db: Queryable, lease: BuildLease): Promise<"held" | "lost"> {
  const rows = await db.update(baseSnapshots).set({ heartbeatAt: sql`now()` }).where(leased(lease)).returning({ id: baseSnapshots.id });
  return rows.length === 1 ? "held" : "lost";
}

export async function abandonStaleBaseSnapshotBuild(db: Queryable, provisionHash: ProvisionHash, sandboxGroupId: SandboxGroupId, staleMs: number): Promise<BaseSnapshotBuild | null> {
  const [row] = await db
    .update(baseSnapshots)
    .set({ status: "failed", error: `abandoned stale: no heartbeat for ${staleMs} ms`, finishedAt: sql`now()` })
    .where(and(buildingFor(provisionHash, sandboxGroupId), sql`${baseSnapshots.heartbeatAt} < now() - make_interval(secs => ${staleMs / 1_000})`))
    .returning();
  return row ? toBuild(row) : null;
}

export async function abandonStaleBaseSnapshotBuilds(db: Queryable, staleMs: number): Promise<BaseSnapshotBuildId[]> {
  const rows = await db
    .update(baseSnapshots)
    .set({ status: "failed", error: `abandoned stale: no heartbeat for ${staleMs} ms`, finishedAt: sql`now()` })
    .where(and(eq(baseSnapshots.status, "building"), sql`${baseSnapshots.heartbeatAt} < now() - make_interval(secs => ${staleMs / 1_000})`))
    .returning({ id: baseSnapshots.id });
  return rows.map((row) => row.id);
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
    settleFailed: (lease: BuildLease, error: unknown) => markBaseSnapshotFailed(db, lease, error instanceof Error ? error.message : String(error)),
    retire: (id: BaseSnapshotBuildId) => retireBaseSnapshot(db, id),
  };
}

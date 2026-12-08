import { BaseSnapshotBuildId, ProvisionHash, SandboxGroupId, SandboxId, SnapshotId } from "@factory/core";
import { describeDb, freshDatabase, type TestDatabase, untilWaitingOnLock } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import {
  abandonStaleBaseSnapshotBuild,
  newestBaseSnapshotOverview,
  type BuildLease,
  claimBaseSnapshotBuild,
  getBaseSnapshotBuild,
  heartbeatBaseSnapshotBuild,
  LeaseLost,
  markBaseSnapshotFailed,
  markBaseSnapshotReady,
  readyBaseSnapshot,
  recordBuilderSandbox,
  retireBaseSnapshot,
} from "./base-snapshots";
import { migrate } from "./migrate";
import { createDatabase, type Database } from "./pool";
import { baseSnapshots } from "./schema";

const hash = () => ProvisionHash.parse(randomBytes(32).toString("hex"));
const sandbox = { id: SandboxId.parse("sbx-18p4gdc2crku7bikc738990cg"), groupId: SandboxGroupId.parse("sbg-dc2crkm7bikc73899050") };
const snapshot = (n: number) => SnapshotId.parse(`snp-dc2cstj5lo3g009g81v${n}`);

describeDb("base snapshot builds on Postgres", () => {
  let database: TestDatabase;
  let pg: Database;

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 2);
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  const STALE_MS = 3 * 60_000;
  const otherGroup = SandboxGroupId.parse("sbg-dc2crkm7bikc7389905g");
  const claimed = async (provisionHash: ProvisionHash, group = sandbox.groupId, owner: string = randomUUID()): Promise<BuildLease> => {
    const claim = await claimBaseSnapshotBuild(pg.db, provisionHash, group, owner);
    if (claim.kind !== "claimed") throw new Error(`expected a claim, got ${claim.kind}`);
    return claim.lease;
  };
  const reserve = async (provisionHash: ProvisionHash, group = sandbox.groupId) => {
    const lease = await claimed(provisionHash, group);
    await recordBuilderSandbox(pg.db, lease, { ...sandbox, groupId: group });
    return lease;
  };
  const ageHeartbeat = (id: BaseSnapshotBuildId, ms: number) =>
    pg.db.update(baseSnapshots).set({ heartbeatAt: sql`now() - make_interval(secs => ${ms / 1_000})` }).where(eq(baseSnapshots.id, id));

  test("a claimed build is building under its lease, then holds its sandbox, then is ready with its snapshot", async () => {
    const provisionHash = hash();
    const lease = await claimed(provisionHash);
    const { id } = lease;
    expect(await getBaseSnapshotBuild(pg.db, id)).toMatchObject({ status: "building", provisionHash, sandboxId: null, leaseOwner: lease.owner, heartbeatAt: expect.any(Date) });

    await recordBuilderSandbox(pg.db, lease, sandbox);
    expect(await getBaseSnapshotBuild(pg.db, id)).toMatchObject({ status: "building", sandboxId: sandbox.id, sandboxGroupId: sandbox.groupId });
    expect(await readyBaseSnapshot(pg.db, provisionHash, sandbox.groupId)).toBeNull();

    const ready = await markBaseSnapshotReady(pg.db, lease, snapshot(0));
    expect(ready).toMatchObject({ id, status: "ready", snapshotId: snapshot(0), sandboxGroupId: sandbox.groupId });
    expect(await readyBaseSnapshot(pg.db, provisionHash, sandbox.groupId)).toEqual(ready);
  });

  test("the current ready snapshot is the newest ready one for that hash; failed and other hashes don't count", async () => {
    const provisionHash = hash();
    const failed = await reserve(provisionHash);
    await markBaseSnapshotFailed(pg.db, failed, "install exited 1");
    await markBaseSnapshotReady(pg.db, await reserve(provisionHash), snapshot(1));
    await pg.db.insert(baseSnapshots).values({ id: BaseSnapshotBuildId.parse(`base_${randomUUID()}`), provisionHash, sandboxGroupId: sandbox.groupId, status: "ready", snapshotId: snapshot(2), finishedAt: sql`now() + interval '1 second'` });

    expect((await readyBaseSnapshot(pg.db, provisionHash, sandbox.groupId))?.snapshotId).toBe(snapshot(2));
    expect(await readyBaseSnapshot(pg.db, hash(), sandbox.groupId)).toBeNull();
    expect(await getBaseSnapshotBuild(pg.db, failed.id)).toMatchObject({ status: "failed", error: "install exited 1" });
  });

  test("a ready snapshot counts only for the sandbox group it was captured in", async () => {
    const provisionHash = hash();
    const lease = await reserve(provisionHash);
    await markBaseSnapshotReady(pg.db, lease, snapshot(4));

    expect(await readyBaseSnapshot(pg.db, provisionHash, otherGroup)).toBeNull();
    expect((await readyBaseSnapshot(pg.db, provisionHash, sandbox.groupId))?.id).toBe(lease.id);
  });

  test("retiring moves only a ready row to gone, keeps its snapshot, and drops it from the ready lookup", async () => {
    const provisionHash = hash();
    const lease = await reserve(provisionHash);
    const { id } = lease;
    expect(await retireBaseSnapshot(pg.db, id)).toBe(false);
    await markBaseSnapshotReady(pg.db, lease, snapshot(5));

    expect(await retireBaseSnapshot(pg.db, id)).toBe(true);
    const gone = await getBaseSnapshotBuild(pg.db, id);
    expect(gone).toMatchObject({ status: "gone", snapshotId: snapshot(5), sandboxGroupId: sandbox.groupId, retiredAt: expect.any(Date) });
    expect(await readyBaseSnapshot(pg.db, provisionHash, sandbox.groupId)).toBeNull();

    expect(await retireBaseSnapshot(pg.db, id)).toBe(false);
    expect(await getBaseSnapshotBuild(pg.db, id)).toEqual(gone);
    await expect(markBaseSnapshotReady(pg.db, lease, snapshot(6))).rejects.toBeInstanceOf(LeaseLost);
  });

  test("only a building row moves; a settled build stays settled", async () => {
    const lease = await reserve(hash());
    await markBaseSnapshotFailed(pg.db, lease, "boom");
    await expect(markBaseSnapshotReady(pg.db, lease, snapshot(3))).rejects.toBeInstanceOf(LeaseLost);
    await expect(recordBuilderSandbox(pg.db, lease, sandbox)).rejects.toBeInstanceOf(LeaseLost);
    await expect(markBaseSnapshotFailed(pg.db, lease, "again")).rejects.toBeInstanceOf(LeaseLost);
    expect(await heartbeatBaseSnapshotBuild(pg.db, lease)).toBe("lost");
    expect(await getBaseSnapshotBuild(pg.db, lease.id)).toMatchObject({ status: "failed", error: "boom" });
  });

  test("the table refuses rows whose status and columns disagree", async () => {
    const base = { provisionHash: hash(), finishedAt: new Date() };
    await expect(pg.db.insert(baseSnapshots).values({ ...base, id: "base_00000000-0000-0000-0000-000000000001" as never, status: "ready" }).execute()).rejects.toMatchObject({
      cause: { constraint: "base_snapshots_ready_has_snapshot" },
    });
    await expect(pg.db.insert(baseSnapshots).values({ ...base, id: "base_00000000-0000-0000-0000-000000000002" as never, status: "failed" }).execute()).rejects.toMatchObject({
      cause: { constraint: "base_snapshots_failed_has_error" },
    });
    await expect(pg.db.insert(baseSnapshots).values({ ...base, id: "base_00000000-0000-0000-0000-000000000003" as never, sandboxGroupId: sandbox.groupId, leaseOwner: "a", heartbeatAt: new Date() }).execute()).rejects.toMatchObject({
      cause: { constraint: "base_snapshots_finished_iff_settled" },
    });
    const ready = { ...base, status: "ready" as const, snapshotId: snapshot(7), sandboxGroupId: sandbox.groupId };
    await expect(pg.db.insert(baseSnapshots).values({ ...ready, id: "base_00000000-0000-0000-0000-000000000004" as never, status: "gone" }).execute()).rejects.toMatchObject({
      cause: { constraint: "base_snapshots_retired_iff_gone" },
    });
    await expect(pg.db.insert(baseSnapshots).values({ ...ready, id: "base_00000000-0000-0000-0000-000000000005" as never, retiredAt: new Date() }).execute()).rejects.toMatchObject({
      cause: { constraint: "base_snapshots_retired_iff_gone" },
    });
    await expect(pg.db.insert(baseSnapshots).values({ ...base, id: "base_00000000-0000-0000-0000-000000000006" as never, status: "gone", retiredAt: new Date() }).execute()).rejects.toMatchObject({
      cause: { constraint: "base_snapshots_ready_has_snapshot" },
    });
  });

  test("a second claim under a fresh lease is busy", async () => {
    const provisionHash = hash();
    const first = await claimed(provisionHash);

    const second = await claimBaseSnapshotBuild(pg.db, provisionHash, sandbox.groupId, randomUUID());

    expect(second).toMatchObject({ kind: "busy", build: { id: first.id, status: "building", leaseOwner: first.owner, heartbeatAt: expect.any(Date) } });
    expect(await claimBaseSnapshotBuild(pg.db, provisionHash, otherGroup, randomUUID()), "another group builds on its own").toMatchObject({ kind: "claimed" });
    expect(await claimBaseSnapshotBuild(pg.db, provisionHash, sandbox.groupId, first.owner), "a retry of the same run adopts its row").toEqual({ kind: "claimed", lease: first, adopted: true });
    await markBaseSnapshotFailed(pg.db, first, "install exited 1");
    expect(await claimBaseSnapshotBuild(pg.db, provisionHash, sandbox.groupId, randomUUID()), "a settled row frees the claim").toMatchObject({ kind: "claimed", adopted: false });
  });

  test("a claim once the hash and group have a ready snapshot is settled and starts no build", async () => {
    const provisionHash = hash();
    const ready = await markBaseSnapshotReady(pg.db, await reserve(provisionHash), snapshot(0));

    expect(await claimBaseSnapshotBuild(pg.db, provisionHash, sandbox.groupId, randomUUID())).toEqual({ kind: "settled" });
    expect(await claimBaseSnapshotBuild(pg.db, provisionHash, otherGroup, randomUUID()), "another group has no ready snapshot").toMatchObject({ kind: "claimed" });
    expect(await retireBaseSnapshot(pg.db, ready.id)).toBe(true);
    expect(await claimBaseSnapshotBuild(pg.db, provisionHash, sandbox.groupId, randomUUID()), "a retired snapshot frees the claim").toMatchObject({ kind: "claimed", adopted: false });
  });

  test("a retry that adopts its own row refreshes the heartbeat, so a waiter cannot abandon it as stale", async () => {
    const provisionHash = hash();
    const lease = await reserve(provisionHash);
    await ageHeartbeat(lease.id, STALE_MS + 1_000);

    expect(await claimBaseSnapshotBuild(pg.db, provisionHash, sandbox.groupId, lease.owner)).toEqual({ kind: "claimed", lease, adopted: true });
    expect(await abandonStaleBaseSnapshotBuild(pg.db, provisionHash, sandbox.groupId, STALE_MS)).toBeNull();
    expect(await heartbeatBaseSnapshotBuild(pg.db, lease)).toBe("held");
  });

  test("markReady after a lost heartbeat throws LeaseLost", async () => {
    const provisionHash = hash();
    const lease = await reserve(provisionHash);
    expect(await heartbeatBaseSnapshotBuild(pg.db, lease)).toBe("held");
    await ageHeartbeat(lease.id, STALE_MS + 1_000);
    expect(await abandonStaleBaseSnapshotBuild(pg.db, provisionHash, sandbox.groupId, STALE_MS)).toMatchObject({ id: lease.id, status: "failed" });

    expect(await heartbeatBaseSnapshotBuild(pg.db, lease)).toBe("lost");
    await expect(markBaseSnapshotReady(pg.db, lease, snapshot(8))).rejects.toBeInstanceOf(LeaseLost);
    expect(await getBaseSnapshotBuild(pg.db, lease.id)).toMatchObject({ status: "failed", error: expect.stringContaining("abandoned stale") });
    expect(await readyBaseSnapshot(pg.db, provisionHash, sandbox.groupId)).toBeNull();
  });

  test("a heartbeat keeps the lease fresh, and a lease held by another owner is not this one's", async () => {
    const provisionHash = hash();
    const lease = await reserve(provisionHash);
    await ageHeartbeat(lease.id, STALE_MS + 1_000);
    expect(await heartbeatBaseSnapshotBuild(pg.db, lease)).toBe("held");
    expect(await abandonStaleBaseSnapshotBuild(pg.db, provisionHash, sandbox.groupId, STALE_MS)).toBeNull();
    const impostor = { id: lease.id, owner: randomUUID() };
    expect(await heartbeatBaseSnapshotBuild(pg.db, impostor)).toBe("lost");
    await expect(markBaseSnapshotReady(pg.db, impostor, snapshot(9))).rejects.toBeInstanceOf(LeaseLost);
    expect(await getBaseSnapshotBuild(pg.db, lease.id)).toMatchObject({ status: "building", leaseOwner: lease.owner });
  });

  test("abandonStale fails a stale row and leaves a fresh one", async () => {
    const provisionHash = hash();
    const stale = await reserve(provisionHash);
    const fresh = await reserve(provisionHash, otherGroup);
    await ageHeartbeat(stale.id, STALE_MS + 1_000);
    await ageHeartbeat(fresh.id, STALE_MS - 30_000);

    expect(await abandonStaleBaseSnapshotBuild(pg.db, provisionHash, otherGroup, STALE_MS)).toBeNull();
    const abandoned = await abandonStaleBaseSnapshotBuild(pg.db, provisionHash, sandbox.groupId, STALE_MS);

    expect(abandoned).toMatchObject({ id: stale.id, status: "failed", sandboxId: sandbox.id, error: expect.stringContaining("abandoned stale") });
    expect(await getBaseSnapshotBuild(pg.db, fresh.id)).toMatchObject({ status: "building", leaseOwner: fresh.owner });
    expect(await abandonStaleBaseSnapshotBuild(pg.db, provisionHash, sandbox.groupId, STALE_MS), "nothing left to abandon").toBeNull();
    expect(await claimBaseSnapshotBuild(pg.db, provisionHash, sandbox.groupId, randomUUID())).toMatchObject({ kind: "claimed" });
  });

  test("a claim made while the holder commits its build to ready settles on the ready build instead of starting a second", async () => {
    const provisionHash = hash();
    const holder = await reserve(provisionHash);
    const racing = createDatabase(database.url, 2);
    try {
      let commit = () => {};
      const committing = new Promise<void>((resolve) => (commit = resolve));
      let markedReady = () => {};
      const marked = new Promise<void>((resolve) => (markedReady = resolve));
      const holderCommit = racing.db.transaction(async (tx) => {
        await markBaseSnapshotReady(tx, holder, snapshot(1));
        markedReady();
        await committing;
      });
      await marked;

      const claim = claimBaseSnapshotBuild(pg.db, provisionHash, sandbox.groupId, randomUUID());
      await untilWaitingOnLock(database.url);
      commit();
      await holderCommit;

      expect(await claim).toEqual({ kind: "settled" });
      const rows = await pg.db.select({ status: baseSnapshots.status }).from(baseSnapshots).where(eq(baseSnapshots.provisionHash, provisionHash));
      expect(rows.map((row) => row.status)).toEqual(["ready"]);
    } finally {
      await racing.end();
    }
  });

  test("the table refuses a building row without a lease, and a second building row for one hash and group", async () => {
    const provisionHash = hash();
    const row = (n: number) => ({ id: BaseSnapshotBuildId.parse(`base_00000000-0000-0000-0000-00000000010${n}`), provisionHash, sandboxGroupId: sandbox.groupId });
    await expect(pg.db.insert(baseSnapshots).values(row(1)).execute()).rejects.toMatchObject({ cause: { constraint: "base_snapshots_building_has_lease" } });
    await pg.db.insert(baseSnapshots).values({ ...row(2), leaseOwner: "a", heartbeatAt: new Date() });
    await expect(pg.db.insert(baseSnapshots).values({ ...row(3), leaseOwner: "b", heartbeatAt: new Date() }).execute()).rejects.toMatchObject({ cause: { constraint: "base_snapshots_one_building" } });
  });
});

describeDb("the base snapshot overview on Postgres", () => {
  let database: TestDatabase;
  let pg: Database;

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 2);
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  const fail = async (provisionHash: ProvisionHash, error: string) => {
    const lease = await claimBaseSnapshotBuild(pg.db, provisionHash, sandbox.groupId, randomUUID());
    if (lease.kind !== "claimed") throw new Error(`expected a claim, got ${lease.kind}`);
    await markBaseSnapshotFailed(pg.db, lease.lease, error);
  };

  test("it describes the newest build's provision: nothing, then failures up to exhausted, then a newer provision", async () => {
    expect(await newestBaseSnapshotOverview(pg.db)).toBeNull();

    const old = hash();
    await fail(old, "install exited 1");
    expect(await newestBaseSnapshotOverview(pg.db)).toMatchObject({ state: { kind: "missing", failures: 1 }, newest: { status: "failed", error: "install exited 1" } });
    await fail(old, "install exited 2");
    await fail(old, "install exited 3");
    expect(await newestBaseSnapshotOverview(pg.db)).toMatchObject({ state: { kind: "exhausted", failures: 3 }, newest: { status: "failed", error: "install exited 3" } });

    const next = hash();
    const lease = await claimBaseSnapshotBuild(pg.db, next, sandbox.groupId, randomUUID());
    expect(await newestBaseSnapshotOverview(pg.db)).toMatchObject({ state: { kind: "building" }, newest: { status: "building", provisionHash: next } });
    if (lease.kind !== "claimed") throw new Error(`expected a claim, got ${lease.kind}`);
    await markBaseSnapshotReady(pg.db, lease.lease, snapshot(1));
    expect(await newestBaseSnapshotOverview(pg.db)).toMatchObject({ state: { kind: "ready" }, newest: { status: "ready", snapshotId: snapshot(1) } });
  });
});

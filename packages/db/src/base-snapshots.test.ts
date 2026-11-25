import { BaseSnapshotBuildId, ProvisionHash, SandboxGroupId, SandboxId, SnapshotId } from "@factory/core";
import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import {
  getBaseSnapshotBuild,
  markBaseSnapshotFailed,
  markBaseSnapshotReady,
  readyBaseSnapshot,
  recordBuilderSandbox,
  lockBaseSnapshotBuilds,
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

  const reserve = async (provisionHash: ProvisionHash) => {
    const lock = await lockBaseSnapshotBuilds(pg, provisionHash, sandbox.groupId);
    try {
      return (await lock.reserve()).id;
    } finally {
      await lock.release();
    }
  };

  test("a reserved build is building, then holds its sandbox, then is ready with its snapshot", async () => {
    const provisionHash = hash();
    const id = await reserve(provisionHash);
    expect(await getBaseSnapshotBuild(pg.db, id)).toMatchObject({ status: "building", provisionHash, sandboxId: null });

    await recordBuilderSandbox(pg.db, id, sandbox);
    expect(await getBaseSnapshotBuild(pg.db, id)).toMatchObject({ status: "building", sandboxId: sandbox.id, sandboxGroupId: sandbox.groupId });
    expect(await readyBaseSnapshot(pg.db, provisionHash, sandbox.groupId)).toBeNull();

    const ready = await markBaseSnapshotReady(pg.db, id, snapshot(0));
    expect(ready).toMatchObject({ id, status: "ready", snapshotId: snapshot(0), sandboxGroupId: sandbox.groupId });
    expect(await readyBaseSnapshot(pg.db, provisionHash, sandbox.groupId)).toEqual(ready);
  });

  test("the current ready snapshot is the newest ready one for that hash; failed and other hashes don't count", async () => {
    const provisionHash = hash();
    const older = await reserve(provisionHash);
    await recordBuilderSandbox(pg.db, older, sandbox);
    await markBaseSnapshotReady(pg.db, older, snapshot(1));
    const newer = await reserve(provisionHash);
    await recordBuilderSandbox(pg.db, newer, sandbox);
    await markBaseSnapshotReady(pg.db, newer, snapshot(2));
    const failed = await reserve(provisionHash);
    await markBaseSnapshotFailed(pg.db, failed, "install exited 1");
    await reserve(provisionHash);

    expect((await readyBaseSnapshot(pg.db, provisionHash, sandbox.groupId))?.snapshotId).toBe(snapshot(2));
    expect(await readyBaseSnapshot(pg.db, hash(), sandbox.groupId)).toBeNull();
    expect(await getBaseSnapshotBuild(pg.db, failed)).toMatchObject({ status: "failed", error: "install exited 1" });
  });

  test("a ready snapshot counts only for the sandbox group it was captured in", async () => {
    const provisionHash = hash();
    const id = await reserve(provisionHash);
    await recordBuilderSandbox(pg.db, id, sandbox);
    await markBaseSnapshotReady(pg.db, id, snapshot(4));

    expect(await readyBaseSnapshot(pg.db, provisionHash, SandboxGroupId.parse("sbg-dc2crkm7bikc7389905g"))).toBeNull();
    expect((await readyBaseSnapshot(pg.db, provisionHash, sandbox.groupId))?.id).toBe(id);
  });

  test("retiring moves only a ready row to gone, keeps its snapshot, and drops it from the ready lookup", async () => {
    const provisionHash = hash();
    const id = await reserve(provisionHash);
    expect(await retireBaseSnapshot(pg.db, id)).toBe(false);
    await recordBuilderSandbox(pg.db, id, sandbox);
    await markBaseSnapshotReady(pg.db, id, snapshot(5));

    expect(await retireBaseSnapshot(pg.db, id)).toBe(true);
    const gone = await getBaseSnapshotBuild(pg.db, id);
    expect(gone).toMatchObject({ status: "gone", snapshotId: snapshot(5), sandboxGroupId: sandbox.groupId, retiredAt: expect.any(Date) });
    expect(await readyBaseSnapshot(pg.db, provisionHash, sandbox.groupId)).toBeNull();

    expect(await retireBaseSnapshot(pg.db, id)).toBe(false);
    expect(await getBaseSnapshotBuild(pg.db, id)).toEqual(gone);
    await expect(markBaseSnapshotReady(pg.db, id, snapshot(6))).rejects.toThrow("is not building");
  });

  test("only a building row moves; a settled build stays settled", async () => {
    const id = await reserve(hash());
    await markBaseSnapshotFailed(pg.db, id, "boom");
    await expect(markBaseSnapshotReady(pg.db, id, snapshot(3))).rejects.toThrow("is not building");
    await expect(recordBuilderSandbox(pg.db, id, sandbox)).rejects.toThrow("is not building");
    await expect(markBaseSnapshotFailed(pg.db, id, "again")).rejects.toThrow("is not building");
    expect(await getBaseSnapshotBuild(pg.db, id)).toMatchObject({ status: "failed", error: "boom" });
  });

  test("the table refuses rows whose status and columns disagree", async () => {
    const base = { provisionHash: hash(), finishedAt: new Date() };
    await expect(pg.db.insert(baseSnapshots).values({ ...base, id: "base_00000000-0000-0000-0000-000000000001" as never, status: "ready" }).execute()).rejects.toMatchObject({
      cause: { constraint: "base_snapshots_ready_has_snapshot" },
    });
    await expect(pg.db.insert(baseSnapshots).values({ ...base, id: "base_00000000-0000-0000-0000-000000000002" as never, status: "failed" }).execute()).rejects.toMatchObject({
      cause: { constraint: "base_snapshots_failed_has_error" },
    });
    await expect(pg.db.insert(baseSnapshots).values({ ...base, id: "base_00000000-0000-0000-0000-000000000003" as never }).execute()).rejects.toMatchObject({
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

  test("a second lock on the same hash and group waits for the first; another group does not", async () => {
    const provisionHash = hash();
    const otherGroup = SandboxGroupId.parse("sbg-dc2crkm7bikc7389905g");
    const first = await lockBaseSnapshotBuilds(pg, provisionHash, sandbox.groupId);
    const other = await lockBaseSnapshotBuilds(pg, provisionHash, otherGroup);
    let acquired = false;
    const second = lockBaseSnapshotBuilds(pg, provisionHash, sandbox.groupId).then((lock) => {
      acquired = true;
      return lock;
    });
    await Bun.sleep(200);
    expect(acquired).toBe(false);

    await first.release();
    await (await second).release();
    expect(acquired).toBe(true);
    await other.release();
  });

  test("reserving under the lock fails the building rows a dead holder left in that group, and only those", async () => {
    const provisionHash = hash();
    const otherGroup = SandboxGroupId.parse("sbg-dc2crkm7bikc7389905g");
    const dead = await reserve(provisionHash);
    await recordBuilderSandbox(pg.db, dead, sandbox);
    const elsewhere = await lockBaseSnapshotBuilds(pg, provisionHash, otherGroup);
    const { id: inOtherGroup } = await elsewhere.reserve();
    await elsewhere.release();
    const legacy = BaseSnapshotBuildId.parse(`base_${randomUUID()}`);
    await pg.db.insert(baseSnapshots).values({ id: legacy, provisionHash });

    const lock = await lockBaseSnapshotBuilds(pg, provisionHash, sandbox.groupId);
    const reserved = await lock.reserve();
    await lock.release();

    expect(reserved.abandoned.sort()).toEqual([dead, legacy].sort());
    expect(await getBaseSnapshotBuild(pg.db, dead)).toMatchObject({ status: "failed", sandboxId: sandbox.id, error: expect.stringContaining("abandoned") });
    expect(await getBaseSnapshotBuild(pg.db, legacy)).toMatchObject({ status: "failed" });
    expect(await getBaseSnapshotBuild(pg.db, inOtherGroup)).toMatchObject({ status: "building" });
    expect(await getBaseSnapshotBuild(pg.db, reserved.id)).toMatchObject({ status: "building", sandboxGroupId: sandbox.groupId, sandboxId: null });
  });
});

import { type ProvisionHash, SandboxGroupId, SandboxId, SnapshotId } from "@factory/core";
import { baseSnapshotStore, type Database, type ReadyBaseSnapshot } from "@factory/db";

export async function seedReadyBaseSnapshot(database: Database, hash: ProvisionHash, group: SandboxGroupId, snapshotId: string): Promise<ReadyBaseSnapshot> {
  const snapshots = baseSnapshotStore(database);
  const claim = await snapshots.claim(hash, group, `seed:${snapshotId}`);
  if (claim.kind !== "claimed") throw new Error(claim.kind === "busy" ? `base snapshot build ${claim.build.id} is already building for ${group}` : `a ready base snapshot already exists for ${group}`);
  await snapshots.recordSandbox(claim.lease, { id: SandboxId.parse("sbx-builder"), groupId: group });
  return snapshots.markReady(claim.lease, SnapshotId.parse(snapshotId));
}

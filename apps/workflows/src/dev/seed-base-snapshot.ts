import { type ProvisionHash, SandboxGroupId, SandboxId, SnapshotId } from "@factory/core";
import { baseSnapshotStore, type Database, type ReadyBaseSnapshot } from "@factory/db";

/** Writes a ready base snapshot row without building one, for local dev and tests whose sandboxes never restore it. */
export async function seedReadyBaseSnapshot(database: Database, hash: ProvisionHash, group: SandboxGroupId, snapshotId: string): Promise<ReadyBaseSnapshot> {
  const snapshots = baseSnapshotStore(database);
  const claim = await snapshots.claim(hash, group, `seed:${snapshotId}`);
  if (claim.kind === "busy") throw new Error(`base snapshot build ${claim.build.id} is already building for ${group}`);
  await snapshots.recordSandbox(claim.lease, { id: SandboxId.parse("sbx-builder"), groupId: group });
  return snapshots.markReady(claim.lease, SnapshotId.parse(snapshotId));
}

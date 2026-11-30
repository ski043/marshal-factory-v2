import type { ProvisionHash, SandboxGroupId } from "@factory/core";
import { type Queryable, type ReadyBaseSnapshot, readyBaseSnapshot, retireBaseSnapshot } from "@factory/db";
import type { CreateSandbox, SandboxClient, SandboxInfo } from "@factory/sandbox";
import { classify } from "./failure";

export interface SnapshotSandboxDeps {
  db: Queryable;
  sandboxes: Pick<SandboxClient, "create" | "getSnapshot">;
  groupId: SandboxGroupId;
  provisionHash: ProvisionHash;
  log: (msg: string, fields?: Record<string, unknown>) => void;
}

/** How many ready rows one create tries, newest first, retiring each Render no longer has, before it ends with no snapshot. */
const READY_SNAPSHOTS_TRIED = 3;

export type FromSnapshot = { kind: "created"; sandbox: SandboxInfo; base: ReadyBaseSnapshot } | { kind: "no_snapshot" };

export async function createFromReadySnapshot(deps: SnapshotSandboxDeps, spec: Omit<CreateSandbox, "groupId" | "source">): Promise<FromSnapshot> {
  for (let tried = 0; tried < READY_SNAPSHOTS_TRIED; tried++) {
    const base = await readyBaseSnapshot(deps.db, deps.provisionHash, deps.groupId);
    if (!base) break;
    const sandbox = await createFrom(deps, base, spec);
    if (sandbox) return { kind: "created", sandbox, base };
  }
  return { kind: "no_snapshot" };
}

/** Null when Render no longer has the snapshot, which is then retired. */
async function createFrom(deps: SnapshotSandboxDeps, base: ReadyBaseSnapshot, spec: Omit<CreateSandbox, "groupId" | "source">): Promise<SandboxInfo | null> {
  try {
    return await deps.sandboxes.create({ ...spec, groupId: deps.groupId, source: { kind: "snapshot", snapshotId: base.snapshotId } });
  } catch (error) {
    if (classify(error).kind === "transient") throw error;
    const found = await deps.sandboxes.getSnapshot(deps.groupId, base.snapshotId);
    if (found?.status === "available") throw error;
    if (found?.status === "creating") throw new Error(`ready base snapshot ${base.id} points at ${base.snapshotId}, which Render reports still creating: ${String(error)}`);
    const retired = await retireBaseSnapshot(deps.db, base.id);
    deps.log("the ready base snapshot is unusable on Render", { buildId: base.id, snapshotId: base.snapshotId, renderStatus: found?.status ?? "not found", retired, error: String(error) });
    return null;
  }
}

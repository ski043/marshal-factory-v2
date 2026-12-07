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

const READY_SNAPSHOTS_TRIED = 3;

export type FromSnapshot = { kind: "created"; sandbox: SandboxInfo; base: ReadyBaseSnapshot } | { kind: "no_snapshot" };

export async function createFromReadySnapshot(deps: SnapshotSandboxDeps, spec: Omit<CreateSandbox, "groupId" | "source">): Promise<FromSnapshot> {
  for (let tried = 0; tried < READY_SNAPSHOTS_TRIED; tried++) {
    const base = await readyBaseSnapshot(deps.db, deps.provisionHash, deps.groupId);
    if (!base) break;
    const made = await createFrom(deps, base, spec);
    if (made.kind === "created") return { ...made, base };
  }
  return { kind: "no_snapshot" };
}

async function createFrom(deps: SnapshotSandboxDeps, base: ReadyBaseSnapshot, spec: Omit<CreateSandbox, "groupId" | "source">): Promise<{ kind: "created"; sandbox: SandboxInfo } | { kind: "snapshot_gone" }> {
  try {
    return { kind: "created", sandbox: await deps.sandboxes.create({ ...spec, groupId: deps.groupId, source: { kind: "snapshot", snapshotId: base.snapshotId } }) };
  } catch (error) {
    if (classify(error).kind === "transient") throw error;
    const found = await deps.sandboxes.getSnapshot(deps.groupId, base.snapshotId);
    if (found?.status === "available") throw error;
    if (found?.status === "creating") throw new Error(`ready base snapshot ${base.id} points at ${base.snapshotId}, which Render reports still creating: ${String(error)}`);
    const retired = await retireBaseSnapshot(deps.db, base.id);
    deps.log("the ready base snapshot is unusable on Render", { buildId: base.id, snapshotId: base.snapshotId, renderStatus: found?.status ?? "not found", retired, error: String(error) });
    return { kind: "snapshot_gone" };
  }
}

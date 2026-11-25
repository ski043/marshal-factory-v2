// Adapted from render-examples/software-factory (MIT, © 2026 Render Services, Inc.), app/sandbox/snapshot.ts@21ce196
import { type BaseSnapshotBuildId, ProvisionHash, type SandboxGroupId, type SandboxId, type SnapshotId } from "@factory/core";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import type { NetworkPolicy, SandboxClient } from "./client";

export const FACTORY_DIR = "/opt/factory";
export const BASE_SCRIPT_PATH = `${FACTORY_DIR}/base.sh`;

export const BUILDER_EGRESS: NetworkPolicy = {
  type: "allow-list",
  hosts: ["registry.npmjs.org", "github.com", "codeload.github.com", "objects.githubusercontent.com", "deb.debian.org"],
};

const BUILDER_TIMEOUT_SECONDS = 3_600;
const INSTALL_TIMEOUT_MS = 20 * 60_000;

export interface Provision {
  script: string;
  hash: ProvisionHash;
}

export function provision(script: string): Provision {
  return { script, hash: ProvisionHash.parse(createHash("sha256").update(script).digest("hex")) };
}

export function baseProvision(): Provision {
  return provision(readFileSync(new URL("../provision/base.sh", import.meta.url), "utf8"));
}

export const ToolVersions = z.strictObject({
  node: z.string().min(1),
  bun: z.string().min(1),
  git: z.string().min(1),
  claudeAgentAcp: z.string().min(1),
  acpSdk: z.string().min(1),
  runnerUid: z.number().int().positive(),
});
export type ToolVersions = z.infer<typeof ToolVersions>;

export async function verifyBase(sandboxes: SandboxClient, id: SandboxId): Promise<ToolVersions> {
  const last = (await sandboxes.execOrThrow(id, `bash ${BASE_SCRIPT_PATH} verify`)).trim().split("\n").at(-1) ?? "";
  try {
    return ToolVersions.parse(JSON.parse(last));
  } catch (error) {
    throw new Error(`base.sh verify printed ${JSON.stringify(last.slice(0, 300))}`, { cause: error });
  }
}

export interface ReadyBaseSnapshot {
  id: BaseSnapshotBuildId;
  provisionHash: ProvisionHash;
  snapshotId: SnapshotId;
  sandboxGroupId: SandboxGroupId;
}

export interface BaseSnapshotBuildLock {
  reserve(): Promise<{ id: BaseSnapshotBuildId; abandoned: BaseSnapshotBuildId[] }>;
  release(): Promise<void>;
}

export interface BaseSnapshotStore {
  findReady(hash: ProvisionHash, groupId: SandboxGroupId): Promise<ReadyBaseSnapshot | null>;
  /** Waits while another live build for this hash and group holds it. */
  lock(hash: ProvisionHash, groupId: SandboxGroupId): Promise<BaseSnapshotBuildLock>;
  recordSandbox(id: BaseSnapshotBuildId, sandbox: { id: SandboxId; groupId: SandboxGroupId }): Promise<void>;
  markReady(id: BaseSnapshotBuildId, snapshotId: SnapshotId): Promise<ReadyBaseSnapshot>;
  markFailed(id: BaseSnapshotBuildId, error: string): Promise<void>;
  retire(id: BaseSnapshotBuildId): Promise<boolean>;
}

export type Log = (msg: string, fields?: Record<string, unknown>) => void;

const stderrLog: Log = (msg, fields = {}) => console.error(JSON.stringify({ level: "info", component: "base-snapshot", msg, ...fields }));

export interface BuildBaseSnapshotDeps {
  sandboxes: SandboxClient;
  store: BaseSnapshotStore;
  /** Render restores a snapshot only inside the group it was captured in, so this is where job sandboxes will run. */
  groupId: SandboxGroupId;
  provision?: Provision;
  log?: Log;
}

export type BaseSnapshotResult =
  | { outcome: "existing"; snapshot: ReadyBaseSnapshot }
  | { outcome: "built"; snapshot: ReadyBaseSnapshot; sandboxId: SandboxId; versions: ToolVersions };

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export async function buildBaseSnapshot(deps: BuildBaseSnapshotDeps): Promise<BaseSnapshotResult> {
  const { store, groupId } = deps;
  const log = deps.log ?? stderrLog;
  const provisioned = deps.provision ?? baseProvision();
  const lock = await store.lock(provisioned.hash, groupId);
  try {
    return await buildUnderLock(deps, lock, provisioned, log);
  } finally {
    await lock.release().catch((error: unknown) => log("could not release the build lock", { provisionHash: provisioned.hash, error: message(error) }));
  }
}

async function terminateAbandoned(sandboxes: SandboxClient, buildId: BaseSnapshotBuildId, log: Log): Promise<void> {
  try {
    for (const sandbox of await sandboxes.listFirstPage({ name: buildId })) {
      if (sandbox.status !== "terminated") await sandboxes.terminate(sandbox.id);
    }
    log("abandoned base snapshot build taken over", { buildId });
  } catch (error) {
    log("could not terminate an abandoned builder sandbox", { buildId, error: message(error) });
  }
}

async function buildUnderLock(deps: BuildBaseSnapshotDeps, lock: BaseSnapshotBuildLock, { script, hash }: Provision, log: Log): Promise<BaseSnapshotResult> {
  const { sandboxes, store, groupId } = deps;
  for (let existing = await store.findReady(hash, groupId); existing; existing = await store.findReady(hash, groupId)) {
    const found = await sandboxes.getSnapshot(groupId, existing.snapshotId);
    if (found?.status === "available") {
      log("ready base snapshot exists", { provisionHash: hash, sandboxGroupId: groupId, snapshotId: existing.snapshotId });
      return { outcome: "existing", snapshot: existing };
    }
    if (found?.status === "creating") throw new Error(`ready base snapshot ${existing.id} points at ${existing.snapshotId}, which Render reports still creating`);
    const retired = await store.retire(existing.id);
    log("ready base snapshot is gone", { buildId: existing.id, snapshotId: existing.snapshotId, renderStatus: found?.status ?? "not found", retired });
  }

  const { id: buildId, abandoned } = await lock.reserve();
  for (const id of abandoned) await terminateAbandoned(sandboxes, id, log);
  log("base snapshot build started", { buildId, provisionHash: hash, sandboxGroupId: groupId });
  let sandboxId: SandboxId | undefined;
  try {
    const sandbox = await sandboxes.create({ name: buildId, groupId, source: { kind: "base-image" }, networkPolicy: BUILDER_EGRESS, timeoutSeconds: BUILDER_TIMEOUT_SECONDS });
    sandboxId = sandbox.id;
    await store.recordSandbox(buildId, sandbox);
    await sandboxes.waitUntilRunning(sandbox.id);

    await sandboxes.execOrThrow(sandbox.id, `mkdir -p ${FACTORY_DIR}`);
    await sandboxes.writeFile(sandbox.id, BASE_SCRIPT_PATH, script);
    await sandboxes.execOrThrow(sandbox.id, `bash ${BASE_SCRIPT_PATH} install`, { timeoutMs: INSTALL_TIMEOUT_MS });
    const versions = await verifyBase(sandboxes, sandbox.id);
    log("base toolchain verified", { buildId, sandboxId, ...versions });

    const captured = await sandboxes.snapshot(sandbox.id, { name: `factory-base-${hash.slice(0, 12)}`, ttlSeconds: 0 });
    const snapshot = await store.markReady(buildId, captured.id);
    log("base snapshot ready", { buildId, snapshotId: captured.id, sizeBytes: captured.sizeBytes });
    return { outcome: "built", snapshot, sandboxId: sandbox.id, versions };
  } catch (error) {
    await store.markFailed(buildId, message(error)).catch((storeError: unknown) => log("could not mark the build failed", { buildId, error: message(storeError) }));
    throw error;
  } finally {
    if (sandboxId) {
      const id = sandboxId;
      await sandboxes.terminate(id).catch((error: unknown) => log("could not terminate the builder sandbox", { buildId, sandboxId: id, error: message(error) }));
    }
  }
}

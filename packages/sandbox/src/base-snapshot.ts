// Adapted from render-examples/software-factory (MIT, © 2026 Render Services, Inc.), app/sandbox/snapshot.ts@21ce196
import { type BaseSnapshotBuildId, ProvisionHash, type SandboxGroupId, type SandboxId, type SnapshotId } from "@factory/core";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { NetworkPolicy, SandboxClient } from "./client";

export const FACTORY_DIR = "/opt/factory";
export const BASE_SCRIPT_PATH = `${FACTORY_DIR}/base.sh`;

export const BUILDER_EGRESS: NetworkPolicy = {
  type: "allow-list",
  hosts: ["registry.npmjs.org", "github.com", "codeload.github.com", "objects.githubusercontent.com", "deb.debian.org", "downloads.cursor.com"],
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
  codexAcp: z.string().min(1),
  cursorAgent: z.string().min(1),
  grok: z.string().min(1),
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

export interface BuildLease {
  id: BaseSnapshotBuildId;
  owner: string;
}

export type BuildClaim =
  | { kind: "claimed"; lease: BuildLease; adopted: boolean }
  | { kind: "busy"; build: { id: BaseSnapshotBuildId; heartbeatAt: Date } }
  | { kind: "settled" };

export interface BaseSnapshotStore {
  findReady(hash: ProvisionHash, groupId: SandboxGroupId): Promise<ReadyBaseSnapshot | null>;
  claim(hash: ProvisionHash, groupId: SandboxGroupId, owner: string): Promise<BuildClaim>;
  heartbeat(lease: BuildLease): Promise<"held" | "lost">;
  abandonStale(hash: ProvisionHash, groupId: SandboxGroupId, staleMs: number): Promise<{ id: BaseSnapshotBuildId } | null>;
  recordSandbox(lease: BuildLease, sandbox: { id: SandboxId; groupId: SandboxGroupId }): Promise<void>;
  markReady(lease: BuildLease, snapshotId: SnapshotId): Promise<ReadyBaseSnapshot>;
  markFailed(lease: BuildLease, error: string): Promise<void>;
  retire(id: BaseSnapshotBuildId): Promise<boolean>;
}

export const BUILD_LEASE = { heartbeatMs: 30_000, pollMs: 15_000, staleMs: 3 * 60_000 };

export type Log = (msg: string, fields?: Record<string, unknown>) => void;

const stderrLog: Log = (msg, fields = {}) => console.error(JSON.stringify({ level: "info", component: "base-snapshot", msg, ...fields }));

export interface BuildBaseSnapshotDeps {
  sandboxes: SandboxClient;
  store: BaseSnapshotStore;
  /** Render restores a snapshot only inside the group it was captured in, so this is where job sandboxes will run. */
  groupId: SandboxGroupId;
  owner: string;
  provision?: Provision;
  log?: Log;
  lease?: typeof BUILD_LEASE;
}

export type BaseSnapshotResult =
  | { outcome: "existing"; snapshot: ReadyBaseSnapshot }
  | { outcome: "built"; snapshot: ReadyBaseSnapshot; sandboxId: SandboxId; versions: ToolVersions };

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export async function buildBaseSnapshot(deps: BuildBaseSnapshotDeps): Promise<BaseSnapshotResult> {
  const { sandboxes, store, groupId, owner } = deps;
  const log = deps.log ?? stderrLog;
  const timings = deps.lease ?? BUILD_LEASE;
  const provisioned = deps.provision ?? baseProvision();
  const { hash } = provisioned;
  for (;;) {
    const existing = await usableReady(deps, hash, log);
    if (existing) return { outcome: "existing", snapshot: existing };
    const claim = await store.claim(hash, groupId, owner);
    if (claim.kind === "settled") continue;
    if (claim.kind === "claimed") {
      if (claim.adopted) await terminateBuilder(sandboxes, claim.lease.id, log);
      return buildUnderLease(deps, claim.lease, provisioned, timings, log);
    }
    const abandoned = await store.abandonStale(hash, groupId, timings.staleMs);
    if (abandoned) {
      log("abandoned stale", { buildId: abandoned.id, heartbeatAt: claim.build.heartbeatAt.toISOString() });
      await terminateBuilder(sandboxes, abandoned.id, log);
      continue;
    }
    log("base snapshot build busy, waiting", { buildId: claim.build.id, heartbeatAt: claim.build.heartbeatAt.toISOString() });
    await sleep(timings.pollMs);
  }
}

async function usableReady({ sandboxes, store, groupId }: BuildBaseSnapshotDeps, hash: ProvisionHash, log: Log): Promise<ReadyBaseSnapshot | null> {
  for (let existing = await store.findReady(hash, groupId); existing; existing = await store.findReady(hash, groupId)) {
    const found = await sandboxes.getSnapshot(groupId, existing.snapshotId);
    if (found?.status === "available") {
      log("ready base snapshot exists", { provisionHash: hash, sandboxGroupId: groupId, snapshotId: existing.snapshotId });
      return existing;
    }
    if (found?.status === "creating") throw new Error(`ready base snapshot ${existing.id} points at ${existing.snapshotId}, which Render reports still creating`);
    const retired = await store.retire(existing.id);
    log("ready base snapshot is gone", { buildId: existing.id, snapshotId: existing.snapshotId, renderStatus: found?.status ?? "not found", retired });
  }
  return null;
}

export async function terminateBuilder(sandboxes: Pick<SandboxClient, "listFirstPage" | "terminate">, buildId: BaseSnapshotBuildId, log: Log): Promise<void> {
  try {
    for (const sandbox of await sandboxes.listFirstPage({ name: buildId })) {
      if (sandbox.status !== "terminated") await sandboxes.terminate(sandbox.id);
    }
  } catch (error) {
    log("could not terminate an abandoned builder sandbox", { buildId, error: message(error) });
  }
}

function keepLease(store: BaseSnapshotStore, lease: BuildLease, hash: ProvisionHash, heartbeatMs: number, log: Log) {
  const lost = new AbortController();
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const beat = async () => {
    const at = new Date();
    try {
      if ((await store.heartbeat(lease)) === "lost") return lost.abort(new Error(`base snapshot build ${lease.id} lost its lease`));
      log(`base_snapshot.heartbeat hash=${hash} at=${at.toISOString()}`, { buildId: lease.id });
    } catch (error) {
      log("base snapshot heartbeat failed", { buildId: lease.id, error: message(error) });
    }
    if (!stopped) timer = setTimeout(beat, heartbeatMs);
  };
  timer = setTimeout(beat, heartbeatMs);
  const stop = () => {
    stopped = true;
    clearTimeout(timer);
  };
  return { signal: lost.signal, stop };
}

async function buildUnderLease(deps: BuildBaseSnapshotDeps, lease: BuildLease, { script, hash }: Provision, timings: typeof BUILD_LEASE, log: Log): Promise<BaseSnapshotResult> {
  const { sandboxes, store, groupId } = deps;
  const buildId = lease.id;
  const held = keepLease(store, lease, hash, timings.heartbeatMs, log);
  log("base snapshot build started", { buildId, provisionHash: hash, sandboxGroupId: groupId });
  let sandboxId: SandboxId | undefined;
  try {
    const sandbox = await sandboxes.create({ name: buildId, groupId, source: { kind: "base-image" }, networkPolicy: BUILDER_EGRESS, timeoutSeconds: BUILDER_TIMEOUT_SECONDS });
    sandboxId = sandbox.id;
    await store.recordSandbox(lease, sandbox);
    await sandboxes.waitUntilRunning(sandbox.id);

    await sandboxes.execOrThrow(sandbox.id, `mkdir -p ${FACTORY_DIR}`);
    await sandboxes.writeFile(sandbox.id, BASE_SCRIPT_PATH, script);
    held.signal.throwIfAborted();
    await sandboxes.execOrThrow(sandbox.id, `bash ${BASE_SCRIPT_PATH} install`, { timeoutMs: INSTALL_TIMEOUT_MS });
    held.signal.throwIfAborted();
    const versions = await verifyBase(sandboxes, sandbox.id);
    log("base toolchain verified", { buildId, sandboxId, ...versions });

    held.signal.throwIfAborted();
    const captured = await sandboxes.snapshot(sandbox.id, { name: `factory-base-${hash.slice(0, 12)}`, ttlSeconds: 0 });
    const snapshot = await store.markReady(lease, captured.id);
    log("base snapshot ready", { buildId, snapshotId: captured.id, sizeBytes: captured.sizeBytes });
    return { outcome: "built", snapshot, sandboxId: sandbox.id, versions };
  } catch (error) {
    await store.markFailed(lease, message(error)).catch((storeError: unknown) => log("could not mark the build failed", { buildId, error: message(storeError) }));
    throw error;
  } finally {
    held.stop();
    if (sandboxId) {
      const id = sandboxId;
      await sandboxes.terminate(id).catch((error: unknown) => log("could not terminate the builder sandbox", { buildId, sandboxId: id, error: message(error) }));
    }
  }
}

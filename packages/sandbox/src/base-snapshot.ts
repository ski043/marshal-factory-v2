// Adapted from render-examples/software-factory (MIT, © 2026 Render Services, Inc.), app/sandbox/snapshot.ts@21ce196
import { type BaseSnapshotBuildId, ProvisionHash, type SandboxGroupId, type SandboxId, type SnapshotId } from "@factory/core";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import type { NetworkPolicy, SandboxClient } from "./client";

export const FACTORY_DIR = "/opt/factory";
export const BASE_SCRIPT_PATH = `${FACTORY_DIR}/base.sh`;

/** Install-time egress only; jobs restore the snapshot under their own policy. */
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

/** Runs the snapshot's own `base.sh verify`, which fails unless every pinned tool is present at its pin. */
export async function verifyBase(sandboxes: SandboxClient, id: SandboxId): Promise<ToolVersions> {
  const last = (await sandboxes.check(id, `bash ${BASE_SCRIPT_PATH} verify`)).trim().split("\n").at(-1) ?? "";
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

/** Implemented by `baseSnapshotStore` in `@factory/db`. */
export interface BaseSnapshotStore<Ready extends ReadyBaseSnapshot = ReadyBaseSnapshot> {
  findReady(hash: ProvisionHash): Promise<Ready | null>;
  reserve(hash: ProvisionHash): Promise<BaseSnapshotBuildId>;
  recordSandbox(id: BaseSnapshotBuildId, sandbox: { id: SandboxId; groupId: SandboxGroupId }): Promise<void>;
  markReady(id: BaseSnapshotBuildId, snapshotId: SnapshotId): Promise<Ready>;
  markFailed(id: BaseSnapshotBuildId, error: string): Promise<void>;
}

export type Log = (msg: string, fields?: Record<string, unknown>) => void;

const stderrLog: Log = (msg, fields = {}) => console.error(JSON.stringify({ level: "info", component: "base-snapshot", msg, ...fields }));

export interface BuildBaseSnapshotDeps<Ready extends ReadyBaseSnapshot> {
  sandboxes: SandboxClient;
  store: BaseSnapshotStore<Ready>;
  provision?: Provision;
  log?: Log;
}

export type BaseSnapshotResult<Ready extends ReadyBaseSnapshot = ReadyBaseSnapshot> =
  | { outcome: "existing"; snapshot: Ready }
  | { outcome: "built"; snapshot: Ready; sandboxId: SandboxId; versions: ToolVersions };

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Builds the base snapshot for the current provision script, or returns the ready one it already has.
 * The build row is written before the builder sandbox exists and the sandbox is named after it, so a crash
 * at any point leaves a row that leads to the sandbox. The builder is terminated however the build ends.
 */
export async function buildBaseSnapshot<Ready extends ReadyBaseSnapshot>(deps: BuildBaseSnapshotDeps<Ready>): Promise<BaseSnapshotResult<Ready>> {
  const { sandboxes, store } = deps;
  const log = deps.log ?? stderrLog;
  const { script, hash } = deps.provision ?? baseProvision();

  const existing = await store.findReady(hash);
  if (existing) {
    log("ready base snapshot exists", { provisionHash: hash, snapshotId: existing.snapshotId });
    return { outcome: "existing", snapshot: existing };
  }

  const buildId = await store.reserve(hash);
  log("base snapshot build started", { buildId, provisionHash: hash });
  let sandboxId: SandboxId | undefined;
  try {
    const sandbox = await sandboxes.create({ name: buildId, source: { kind: "base-image" }, networkPolicy: BUILDER_EGRESS, timeoutSeconds: BUILDER_TIMEOUT_SECONDS });
    sandboxId = sandbox.id;
    await store.recordSandbox(buildId, sandbox);
    await sandboxes.waitUntilRunning(sandbox.id);

    await sandboxes.check(sandbox.id, `mkdir -p ${FACTORY_DIR}`);
    await sandboxes.writeFile(sandbox.id, BASE_SCRIPT_PATH, script);
    await sandboxes.check(sandbox.id, `bash ${BASE_SCRIPT_PATH} install`, { timeoutMs: INSTALL_TIMEOUT_MS });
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

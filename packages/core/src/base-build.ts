import type { BaseSnapshotBuildId, ProvisionHash, SandboxGroupId } from "./ids";

export type BaseBuildStatus = "building" | "ready" | "failed" | "gone";

export const BASE_BUILD_MAX_FAILURES = 3;

export type BaseBuildState =
  | { kind: "ready" }
  | { kind: "building" }
  | { kind: "missing"; failures: number }
  | { kind: "exhausted"; failures: number };

export function baseBuildState(newestFirst: readonly BaseBuildStatus[]): BaseBuildState {
  if (newestFirst.includes("ready")) return { kind: "ready" };
  if (newestFirst.includes("building")) return { kind: "building" };
  const settled = newestFirst.findIndex((status) => status !== "failed");
  const failures = settled === -1 ? newestFirst.length : settled;
  return failures >= BASE_BUILD_MAX_FAILURES ? { kind: "exhausted", failures } : { kind: "missing", failures };
}

/** The hour lets a run that died before it wrote its row be retried once Render's dedupe no longer returns it. */
export const baseBuildKey = (hash: ProvisionHash, group: SandboxGroupId, priorBuilds: number, at: Date): string =>
  `buildBaseSnapshot:${hash.slice(0, 12)}:${group}:${priorBuilds}:${Math.floor(at.getTime() / 3_600_000)}`;

export const baseBuildAgainKey = (exhaustingBuild: BaseSnapshotBuildId): string => `buildBaseSnapshot:again:${exhaustingBuild}`;

import type { ProvisionHash, RepoFullName, SandboxGroupId, TaskStarter, TurnOutcome } from "@factory/core";
import type { Db } from "@factory/db";
import type { DriverHostOptions } from "@factory/driver/host";
import type { NetworkPolicy, SandboxClient } from "@factory/sandbox";
import type { CrashHook } from "./crash";

export interface TurnTimings {
  segmentMs: number;
  reattachDelayMs: (n: number) => number;
  batchLines: number;
  batchMs: number;
}

export const TURN_TIMINGS: TurnTimings = {
  segmentMs: 10 * 60_000,
  reattachDelayMs: (n) => Math.min(1_000 * 2 ** (n - 1), 30_000),
  batchLines: 50,
  batchMs: 250,
};

export type GitHubBlock = Extract<TurnOutcome, "failed_no_github_app" | "failed_github_not_installed">;

export type RepoAccess = { kind: "granted"; cloneUrl: string; token: string } | { kind: "blocked"; outcome: GitHubBlock };

/** Production clones the job's repo; `scratch` is an empty repo for ops checks that need no GitHub App. */
export type WorkspaceSource = { mode: "clone"; access: (repo: RepoFullName) => Promise<RepoAccess> } | { mode: "scratch" };

export interface TurnDeps {
  db: Db;
  sandboxes: SandboxClient;
  groupId: SandboxGroupId;
  provisionHash: ProvisionHash;
  tasks: TaskStarter;
  networkPolicy: NetworkPolicy;
  sandboxEnv: Record<string, string>;
  driver: DriverHostOptions;
  workspace: { rootInSandbox: string; user: string | null };
  source: WorkspaceSource;
  crash: CrashHook;
  clock: () => Date;
  timings: TurnTimings;
  log: (msg: string, fields?: Record<string, unknown>) => void;
}

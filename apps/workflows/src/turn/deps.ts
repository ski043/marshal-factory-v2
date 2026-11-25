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

export type RepoAccess = { kind: "granted" } | { kind: "blocked"; outcome: GitHubBlock };

/** A read-only token for one clone: minted only when a checkout is missing, and revoked once the clone is done. */
export interface CloneCredential {
  cloneUrl: string;
  token: string;
  revoke(): Promise<void>;
}

export type WorkspaceSource =
  | { mode: "clone"; access: (repo: RepoFullName) => Promise<RepoAccess>; mint: (repo: RepoFullName) => Promise<CloneCredential> }
  | { mode: "scratch" };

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
  /** Leaves the sandbox of an ended turn running, for auditTurn to read; otherwise it is terminated once nothing needs it. */
  keepSandbox: boolean;
  clock: () => Date;
  timings: TurnTimings;
  log: (msg: string, fields?: Record<string, unknown>) => void;
}

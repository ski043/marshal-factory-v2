import type { ProvisionHash, RepoFullName, SandboxGroupId, TaskStarter, TurnId, TurnOutcome } from "@factory/core";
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

export interface CloneCredential {
  cloneUrl: string;
  token: string;
  revoke(): Promise<void>;
}

export type WorkspaceSource =
  | { mode: "clone"; access: (repo: RepoFullName) => Promise<RepoAccess>; mint: (repo: RepoFullName) => Promise<CloneCredential> }
  | { mode: "scratch" };

export interface LlmAccess {
  baseUrl: string;
  tokenFor: (turn: TurnId) => string;
  /** How long `end_turn` waits for model calls still open before it freezes the turn's cost. */
  settleMs: number;
}

export interface TurnDeps {
  db: Db;
  sandboxes: SandboxClient;
  groupId: SandboxGroupId;
  provisionHash: ProvisionHash;
  tasks: TaskStarter;
  networkPolicy: NetworkPolicy;
  sandboxEnv: Record<string, string>;
  /** The factory's model proxy as the agent reaches it, and the turn's token for it. */
  llm: LlmAccess;
  driver: DriverHostOptions;
  workspace: { rootInSandbox: string; user: string | null };
  source: WorkspaceSource;
  crash: CrashHook;
  keepSandbox: boolean;
  clock: () => Date;
  timings: TurnTimings;
  log: (msg: string, fields?: Record<string, unknown>) => void;
}

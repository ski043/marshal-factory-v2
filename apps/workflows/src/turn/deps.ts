import type { ProvisionHash, SandboxGroupId, TaskStarter } from "@factory/core";
import type { Db } from "@factory/db";
import type { DriverHostOptions } from "@factory/driver/host";
import type { NetworkPolicy, SandboxClient } from "@factory/sandbox";
import type { CrashHook } from "./crash";

export interface TurnTimings {
  segmentMs: number;
  /** The wait before reattaching after the n-th dropped exec in a row, n from 1. */
  backoffMs: (n: number) => number;
  batchLines: number;
  batchMs: number;
}

export const TURN_TIMINGS: TurnTimings = {
  segmentMs: 10 * 60_000,
  backoffMs: (n) => Math.min(1_000 * 2 ** (n - 1), 30_000),
  batchLines: 50,
  batchMs: 250,
};

export interface TurnDeps {
  db: Db;
  sandboxes: SandboxClient;
  groupId: SandboxGroupId;
  provisionHash: ProvisionHash;
  tasks: TaskStarter;
  networkPolicy: NetworkPolicy;
  /** The job sandbox's env, readable by the agent: the model key only. */
  sandboxEnv: Record<string, string>;
  driver: DriverHostOptions;
  /** Where /workspace is in the sandbox, and the user the agent's checkout belongs to. Tests move both. */
  workspace: { root: string; user: string | null };
  crash: CrashHook;
  clock: () => Date;
  timings: TurnTimings;
  log: (msg: string, fields?: Record<string, unknown>) => void;
}

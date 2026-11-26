import type { TaskStarter } from "@factory/core";
import type { Db } from "@factory/db";
import type { SandboxClient } from "@factory/sandbox";
import type { JobCrashHook } from "./crash";

export interface JobDeps {
  db: Db;
  tasks: TaskStarter;
  maxRunning: number;
  /** How long ending a turn waits for its open model calls to settle. */
  llmSettleMs: number;
  sandboxes: Pick<SandboxClient, "terminate">;
  crash: JobCrashHook;
  clock: () => Date;
  log: (msg: string, fields?: Record<string, unknown>) => void;
}

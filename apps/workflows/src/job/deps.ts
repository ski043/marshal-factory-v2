import type { SandboxId, TaskStarter, TurnId } from "@factory/core";
import type { Db } from "@factory/db";
import type { ControlMessage } from "@factory/driver/host";
import type { PrReader } from "@factory/github";
import type { SandboxClient } from "@factory/sandbox";
import type { JobCrashHook } from "./crash";

export interface JobDeps {
  db: Db;
  tasks: TaskStarter;
  maxRunning: number;
  llmSettleMs: number;
  sandboxes: Pick<SandboxClient, "terminate">;
  deliverControl: (sandboxId: SandboxId, turn: TurnId, message: ControlMessage) => Promise<void>;
  /** Runs the turn's own loop in this run, which follows the driver to its end: runTurn's run was cancelled. */
  followTurn: (turn: TurnId) => Promise<void>;
  /** A reader for this run's GitHub reads, or null without an App. advanceJob asks once per run and logs its read count. */
  prReader: () => Promise<PrReader | null>;
  crash: JobCrashHook;
  clock: () => Date;
  sleep: (ms: number) => Promise<void>;
  log: (msg: string, fields?: Record<string, unknown>) => void;
}

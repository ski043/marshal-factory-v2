import type { SandboxId, TaskStarter, TurnId } from "@factory/core";
import type { Db } from "@factory/db";
import type { ControlMessage } from "@factory/driver/host";
import type { PrReader } from "@factory/github";
import type { SandboxClient } from "@factory/sandbox";
import type { CommandStop } from "../command/run-command";
import type { LinearConnection } from "../sources/links";
import type { JobCrashHook } from "./crash";

export interface JobDeps {
  db: Db;
  runId: string;
  tasks: TaskStarter;
  maxRunning: number;
  keptSandboxMs: number;
  llmSettleMs: number;
  sandboxes: Pick<SandboxClient, "terminate">;
  deliverControl: (sandboxId: SandboxId, turn: TurnId, message: ControlMessage) => Promise<void>;
  stopCommand: CommandStop;
  /** Runs the turn's own loop in this run, which follows the driver to its end: runTurn's run was cancelled. */
  followTurn: (turn: TurnId) => Promise<void>;
  prReader: () => Promise<PrReader | null>;
  /** Null while Linear is not connected. */
  linear: () => Promise<LinearConnection | null>;
  /** The dashboard origin for links in source notes, resolved on first use; null when it cannot be found. */
  publicUrl: () => Promise<string | null>;
  crash: JobCrashHook;
  clock: () => Date;
  sleep: (ms: number) => Promise<void>;
  log: (msg: string, fields?: Record<string, unknown>) => void;
}

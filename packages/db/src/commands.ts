import { type AttemptNumber, type CommandId, type CommandOutcome, COMMAND_LIMITS, type JobId, type SandboxId } from "@factory/core";
import { commandEnded, commandOutput, commandRequested, commandStarted } from "@factory/events";
import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "./pool";
import { attempts, events } from "./schema";
import { insertEvents, isDeadlock, type NewEvent, VersionConflict } from "./store";
import { attemptStream, commandStream } from "./streams";
import { wakeJob } from "./wakes";

export interface CommandRef {
  job: JobId;
  attempt: AttemptNumber;
  id: CommandId;
}

export type CommandLifecycle =
  | { kind: "started"; runId: string }
  | { kind: "ended"; outcome: CommandOutcome; exitCode: number | null; bytes: number; truncated: boolean };

export interface CommandChunk {
  stream: "out" | "err";
  text: string;
}

const lifecycleEvent = (command: CommandRef, fact: CommandLifecycle): NewEvent =>
  fact.kind === "started"
    ? { type: commandStarted, source: "workflows", payload: { id: command.id, run_id: fact.runId }, idempotencyKey: `command-started:${command.id}` }
    : {
        type: commandEnded,
        source: "workflows",
        payload: { id: command.id, outcome: fact.outcome, exit_code: fact.exitCode, bytes: fact.bytes, truncated: fact.truncated },
        idempotencyKey: `command-ended:${command.id}`,
      };

/**
 * The only writer of command.started and command.ended. The reactor fences on the attempt stream version it decided from;
 * the task's end is keyed only, so the first end of a command wins, whoever writes it.
 */
export async function recordCommandFact(db: Db, command: CommandRef, fact: CommandLifecycle, expectedVersion?: number): Promise<"recorded" | "already" | "conflict"> {
  const stream = attemptStream(command.job, command.attempt);
  try {
    return await db.transaction(async (tx) => {
      const [row] = await insertEvents(tx, stream, [lifecycleEvent(command, fact)], { expectedVersion });
      if (!row?.inserted) return "already";
      if (fact.kind === "ended") await wakeJob(tx, command.job);
      return "recorded";
    });
  } catch (error) {
    if ((error instanceof VersionConflict && error.stream === stream) || isDeadlock(error)) return "conflict";
    throw error;
  }
}

/**
 * The only writer of command streams. Chunk `from + i` lands at stream version `from + i + 1` under the key of its seq,
 * so a resent chunk returns the first and a line is never doubled or reordered.
 */
export async function appendCommandOutput(db: Db, command: CommandRef, from: number, chunks: readonly CommandChunk[]): Promise<number> {
  if (chunks.length === 0) return from;
  const batch: NewEvent[] = chunks.map((chunk, i) => ({
    type: commandOutput,
    source: "workflows",
    payload: { id: command.id, seq: from + i, stream: chunk.stream, text: chunk.text.slice(0, COMMAND_LIMITS.chunkBytes) },
    idempotencyKey: `command-output:${command.id}:${from + i}`,
  }));
  await db.transaction((tx) => insertEvents(tx, commandStream(command.job, command.attempt, command.id), batch, { expectedVersion: from }));
  return from + chunks.length;
}

export interface CommandRun {
  text: string;
  ended: boolean;
  sandboxId: SandboxId | null;
  workspace: string | null;
}

/** What the runCommand task needs before it touches the sandbox. Null when no such command was requested. */
export async function loadCommandRun(db: Db, command: CommandRef): Promise<CommandRun | null> {
  const rows = await db
    .select({ type: events.type, payload: events.payload })
    .from(events)
    .where(and(eq(events.stream, attemptStream(command.job, command.attempt)), inArray(events.idempotencyKey, [`command-requested:${command.id}`, `command-ended:${command.id}`])));
  const requested = rows.find((r) => r.type === commandRequested.type);
  if (!requested) return null;
  const [slot] = await db
    .select({ sandboxId: attempts.sandboxId, workspace: attempts.workspacePath })
    .from(attempts)
    .where(and(eq(attempts.job, command.job), eq(attempts.n, command.attempt)));
  return { text: commandRequested.payload.parse(requested.payload).text, ended: rows.some((r) => r.type === commandEnded.type), sandboxId: slot?.sandboxId ?? null, workspace: slot?.workspace ?? null };
}

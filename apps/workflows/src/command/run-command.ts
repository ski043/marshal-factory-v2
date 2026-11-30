import { AttemptNumber, CommandId, type CommandOutcome, commandOutcomeOf, JobId, type SandboxId, type TaskStarter } from "@factory/core";
import { appendCommandOutput, type CommandLifecycle, type CommandRef, type Db, kickJob, loadCommandRun, recordCommandFact } from "@factory/db";
import { z } from "zod";
import type { CommandCrashHook } from "./crash";
import { Output } from "./output";

export const RunCommandInput = z.strictObject({ job: JobId, attempt: AttemptNumber, id: CommandId });
export type RunCommandInput = z.infer<typeof RunCommandInput>;

export type CommandExec = (sandboxId: SandboxId, command: { id: CommandId; workspace: string; text: string }, onData: (stream: "stdout" | "stderr", data: string) => void) => Promise<number>;

/** Resolves once no process carrying the command's marker runs in the sandbox and its id can never start there; throws otherwise. A process that dropped the marker or is non-dumpable escapes (#57). */
export type CommandStop = (sandboxId: SandboxId, id: CommandId) => Promise<void>;

export interface CommandDeps {
  db: Db;
  tasks: TaskStarter;
  exec: CommandExec;
  stop: CommandStop;
  crash: CommandCrashHook;
  clock: () => Date;
  log: (msg: string, fields?: Record<string, unknown>) => void;
}

export type CommandResult = { id: CommandId; skipped: "unknown" | "ended" } | { id: CommandId; outcome: CommandOutcome; exitCode: number | null; chunks: number; bytes: number; truncated: boolean };

/** The page needs the first line within 2 s of it being printed. */
export const FLUSH_MS = 500;

export async function runCommand(deps: CommandDeps, input: RunCommandInput): Promise<CommandResult> {
  const ref: CommandRef = input;
  const command = await loadCommandRun(deps.db, ref);
  if (!command) return { id: input.id, skipped: "unknown" };
  if (command.ended) return { id: input.id, skipped: "ended" };
  if (!command.sandboxId || !command.workspace) return end(deps, ref, { outcome: "refused", exitCode: null, chunks: 0, bytes: 0, truncated: false });

  const output = new Output();
  let seq = 0;
  let failed = null as { error: unknown } | null;
  let flushing = Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const flush = async () => {
    const chunks = output.take();
    if (failed || chunks.length === 0) return;
    const from = seq;
    seq = await appendCommandOutput(deps.db, ref, from, chunks);
    await deps.crash("after-output-commit", { from, to: seq });
  };
  const enqueue = () => {
    flushing = flushing.then(flush).catch((error: unknown) => void (failed ??= { error }));
    return flushing;
  };
  const onData = (stream: "stdout" | "stderr", data: string) => {
    output.push(stream === "stdout" ? "out" : "err", data);
    timer ??= setTimeout(() => {
      timer = null;
      void enqueue();
    }, FLUSH_MS);
  };

  await deps.crash("before-exec");
  const started = deps.clock().getTime();
  let exit: { code: number } | { error: unknown };
  try {
    exit = { code: await deps.exec(command.sandboxId, { id: input.id, workspace: command.workspace, text: command.text }, onData) };
  } catch (error) {
    exit = { error };
  }
  const elapsed = deps.clock().getTime() - started;
  if (timer) clearTimeout(timer);
  output.end();
  await enqueue();
  if (failed) throw failed.error;

  // A killed driver verb answers -1 and leaves the command running, so no end is written before the sandbox confirms it stopped.
  await deps.stop(command.sandboxId, input.id);
  const stored = { chunks: seq, bytes: output.bytes, truncated: output.truncated };
  if ("error" in exit || exit.code < 0) {
    deps.log("the command's exec ended without its exit; it is stopped and ends lost", { job: input.job, command: input.id, exit: "error" in exit ? String(exit.error) : exit.code });
    return end(deps, ref, { outcome: "lost", exitCode: null, ...stored });
  }
  await deps.crash("after-exit");
  return end(deps, ref, { outcome: commandOutcomeOf(exit.code, elapsed), exitCode: exit.code, ...stored });
}

async function end(deps: CommandDeps, ref: CommandRef, result: Omit<Extract<CommandResult, { outcome: CommandOutcome }>, "id">): Promise<CommandResult> {
  const fact: CommandLifecycle = { kind: "ended", outcome: result.outcome, exitCode: result.exitCode, bytes: result.bytes, truncated: result.truncated };
  const recorded = await recordCommandFact(deps.db, ref, fact);
  await kickJob(deps.tasks, ref.job, { cause: "command", id: ref.id });
  deps.log("the command ended", { job: ref.job, command: ref.id, recorded, ...result });
  return { id: ref.id, ...result };
}

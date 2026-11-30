import { AttemptNumber, COMMAND_LIMITS, CommandId, type CommandOutcome, commandOutcomeOf, DISPLAY_LINE_MAX, JobId, type SandboxId, sanitizeDisplay, scrubText, type TaskStarter } from "@factory/core";
import { appendCommandOutput, type CommandChunk, type CommandLifecycle, type CommandRef, type Db, kickJob, loadCommandRun, recordCommandFact } from "@factory/db";
import { z } from "zod";
import type { CommandCrashHook } from "./crash";

export const RunCommandInput = z.strictObject({ job: JobId, attempt: AttemptNumber, id: CommandId });
export type RunCommandInput = z.infer<typeof RunCommandInput>;

export type CommandExec = (sandboxId: SandboxId, command: { id: CommandId; workspace: string; text: string }, onData: (stream: "stdout" | "stderr", data: string) => void) => Promise<number>;

export interface CommandDeps {
  db: Db;
  tasks: TaskStarter;
  exec: CommandExec;
  crash: CommandCrashHook;
  clock: () => Date;
  log: (msg: string, fields?: Record<string, unknown>) => void;
}

export type CommandResult = { id: CommandId; skipped: "unknown" | "ended" } | { id: CommandId; outcome: CommandOutcome; exitCode: number | null; chunks: number; bytes: number; truncated: boolean };

/** The page needs the first line within 2 s of it being printed. */
export const FLUSH_MS = 500;
/** An unterminated line longer than this goes out cut, and the rest of it is dropped up to its newline. */
const HOLD_CHARS = 8 * DISPLAY_LINE_MAX;

/** Mirrors scrubText's PEM shape, to tell whether released text stopped inside a key. */
const PEM_BLOCK = /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?(?:-----END [A-Z0-9 ]+-----|$)/g;
const PEM_CLOSED = /-----END [A-Z0-9 ]+-----$/;
const PEM_HELD = "-----BEGIN HELD-----";

const endsInsidePem = (text: string) => {
  const last = [...text.matchAll(PEM_BLOCK)].at(-1)?.[0];
  return last !== undefined && !PEM_CLOSED.test(last);
};

/**
 * One stream's text, released whole lines at a time, so a sequence or a secret split across exec chunks is cleaned whole.
 * A key whose END has not arrived yet stays open: the lines after it are redacted until its END line.
 */
class Lines {
  private tail = "";
  private inPem = false;
  private dropping = false;

  push(data: string): string {
    let text = data;
    if (this.dropping) {
      const newline = text.indexOf("\n");
      if (newline === -1) return "";
      this.dropping = false;
      text = text.slice(newline);
    }
    this.tail += text;
    const end = this.tail.lastIndexOf("\n") + 1;
    if (end > 0) return this.release(end);
    if (this.tail.length <= HOLD_CHARS) return "";
    this.dropping = true;
    return this.release(this.tail.length);
  }

  end(): string {
    return this.release(this.tail.length);
  }

  private release(end: number): string {
    const raw = this.tail.slice(0, end);
    this.tail = this.tail.slice(end);
    if (raw === "") return "";
    const clean = sanitizeDisplay(raw);
    const scrubbed = this.inPem ? PEM_HELD + clean : clean;
    this.inPem = endsInsidePem(scrubbed);
    return scrubText(scrubbed);
  }
}

const cutToBytes = (text: string, max: number) => {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= max) return text;
  let end = max;
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8");
};

function* piecesOf(text: string, max: number): Generator<string> {
  for (let at = 0; at < text.length; ) {
    let end = Math.min(at + max, text.length);
    const last = text.charCodeAt(end - 1);
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
    yield text.slice(at, end);
    at = end;
  }
}

/** Clean output in arrival order, up to COMMAND_LIMITS.outputBytes; past it, output is drained and dropped. */
class Output {
  private readonly lines = { out: new Lines(), err: new Lines() };
  private pending: CommandChunk[] = [];
  bytes = 0;
  truncated = false;

  push(stream: "out" | "err", data: string) {
    if (!this.truncated) this.queue(stream, this.lines[stream].push(data));
  }

  end() {
    for (const stream of ["out", "err"] as const) if (!this.truncated) this.queue(stream, this.lines[stream].end());
  }

  take(): CommandChunk[] {
    const chunks = this.pending.flatMap((chunk) => [...piecesOf(chunk.text, COMMAND_LIMITS.chunkBytes)].map((text) => ({ stream: chunk.stream, text })));
    this.pending = [];
    return chunks;
  }

  private queue(stream: "out" | "err", clean: string) {
    if (clean === "") return;
    const text = cutToBytes(clean, COMMAND_LIMITS.outputBytes - this.bytes);
    if (text !== clean) this.truncated = true;
    this.bytes += Buffer.byteLength(text);
    const last = this.pending.at(-1);
    if (last?.stream === stream) last.text += text;
    else if (text !== "") this.pending.push({ stream, text });
  }
}

/**
 * Runs a requested command once, in the attempt's sandbox, and records its one end. Render never retries this task: a run
 * that dies leaves the command open, and the reactor ends it `lost`.
 */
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

  if ("error" in exit) {
    deps.log("the command's exec failed; the remote process may live on until its timeout", { job: input.job, command: input.id, error: String(exit.error) });
    return end(deps, ref, { outcome: "lost", exitCode: null, chunks: seq, bytes: output.bytes, truncated: output.truncated });
  }
  await deps.crash("after-exit");
  return end(deps, ref, { outcome: commandOutcomeOf(exit.code, elapsed), exitCode: exit.code, chunks: seq, bytes: output.bytes, truncated: output.truncated });
}

async function end(deps: CommandDeps, ref: CommandRef, result: Omit<Extract<CommandResult, { outcome: CommandOutcome }>, "id">): Promise<CommandResult> {
  const fact: CommandLifecycle = { kind: "ended", outcome: result.outcome, exitCode: result.exitCode, bytes: result.bytes, truncated: result.truncated };
  const recorded = await recordCommandFact(deps.db, ref, fact);
  await kickJob(deps.tasks, ref.job, { cause: "command", id: ref.id });
  deps.log("the command ended", { job: ref.job, command: ref.id, recorded, ...result });
  return { id: ref.id, ...result };
}

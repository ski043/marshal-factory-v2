import { CommandId, COMMAND_LIMITS } from "@factory/core";
import { spawn } from "node:child_process";
import { closeSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { constants } from "node:os";
import type { AgentUser } from "./shell";

export const KILL_GRACE_SECONDS = 5;
/** Exit codes of the verb's own refusals, before anything runs. */
export const EXEC_REFUSED = { notADirectory: 2, asRoot: 3, alreadyRan: 4 } as const;
const DRAIN_MS = 1_000;

/** The agent's shell enters the workspace, so root never resolves a path the agent controls. */
const ENTER = 'cd -P -- "$1" || exit 2; exec bash -c "$2"';

export interface ExecCommand {
  id: CommandId;
  workspace: string;
  text: string;
  wallMs: number;
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** `<id> <workspace> <base64 text> [--wall-ms <n>]`. Production never passes --wall-ms. */
export function parseExecCommand(argv: readonly string[]): ExecCommand {
  const [id, workspace, encoded, flag, wall] = argv;
  if (!workspace?.startsWith("/")) throw new Error("exec-command needs an absolute workspace");
  if (encoded === undefined || !BASE64.test(encoded)) throw new Error("exec-command needs the text in base64");
  if (flag !== undefined && (flag !== "--wall-ms" || !/^\d+$/.test(wall ?? ""))) throw new Error("exec-command takes only --wall-ms <n>");
  return { id: CommandId.parse(id), workspace, text: Buffer.from(encoded, "base64").toString("utf8"), wallMs: wall ? Number(wall) : COMMAND_LIMITS.wallMs };
}

/** Runs the text once under `timeout -k`, as the agent uid with PATH and HOME only, and resolves with its exit code. */
export function execCommand(command: ExecCommand, user: AgentUser | null, ran: string): Promise<number> {
  if ((user?.uid ?? process.getuid?.()) === 0) {
    process.stderr.write("exec-command never runs as root\n");
    return Promise.resolve(EXEC_REFUSED.asRoot);
  }
  if (!isDirectory(command.workspace)) {
    process.stderr.write(`the workspace ${command.workspace} is not a directory\n`);
    return Promise.resolve(EXEC_REFUSED.notADirectory);
  }
  if (!claimRun(ran, command.id)) {
    process.stderr.write(`command ${command.id} already ran in this sandbox, and a command runs at most once\n`);
    return Promise.resolve(EXEC_REFUSED.alreadyRan);
  }
  const wall = String(command.wallMs / 1_000);
  const child = spawn("timeout", ["-k", String(KILL_GRACE_SECONDS), wall, "bash", "-c", ENTER, "exec-command", command.workspace, command.text], {
    cwd: "/",
    env: { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", HOME: user?.home ?? process.env.HOME ?? "/" },
    stdio: ["ignore", "pipe", "pipe"],
    ...(user ? { uid: user.uid, gid: user.gid } : {}),
  });
  child.stdout.pipe(process.stdout, { end: false });
  child.stderr.pipe(process.stderr, { end: false });
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      // A process the command left in the background may hold the pipes open; the command is over when timeout exits.
      const drained = Promise.all([child.stdout, child.stderr].map((stream) => new Promise((done) => (stream.readableEnded ? done(null) : stream.once("end", done)))));
      void Promise.race([drained, new Promise((done) => setTimeout(done, DRAIN_MS).unref())]).then(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        resolve(code ?? 128 + (signal ? constants.signals[signal] : 0));
      });
    });
  });
}

/** A root-only marker per command: an exec the sandbox API repeats, such as a retried 503 while the stream opened, runs nothing. */
function claimRun(ran: string, id: CommandId): boolean {
  mkdirSync(ran, { recursive: true, mode: 0o700 });
  try {
    closeSync(openSync(join(ran, id), "wx", 0o600));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

function isDirectory(path: string): boolean {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}


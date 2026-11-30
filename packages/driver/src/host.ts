import { type CommandId, COMMAND_LIMITS, type SandboxId, type TurnId } from "@factory/core";
import { ChangeSet } from "@factory/github";
import { hasEnded, type SandboxClient } from "@factory/sandbox";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  bundlePaths,
  type BundlePaths,
  CHANGE_LIMITS,
  type ChangeLimits,
  ChangeSetRefused,
  ChangeSummary,
  type ControlMessage,
  driverCommand,
  DRIVER_PROTOCOL,
  FACTORY_ROOT,
  FOLLOW_EXIT,
  FOLLOW_SEGMENT_MS,
  type ReapResult,
  ReapResult as ReapResultSchema,
  shellQuote as q,
  type StartResult,
  StartResult as StartResultSchema,
  TurnInput,
  turnPaths,
  turnsDir,
} from "./protocol";
import { fileURLToPath } from "node:url";
import { z } from "zod";

export { ChangeSetRefused };
export type { ChangeLimits, ControlMessage, ReapResult, StartResult };
export { authSecretValues, CHANGE_LIMITS, CREDS_ROOT, FACTORY_ROOT, LOGIN_FILE_ABSENT, LoginText, readLoginFileCommand, secretValuesOf, type TurnAuth, TurnInput, turnPaths } from "./protocol";
export type HostStart = StartResult | { kind: "gone" };
export { DRIVER_PROTOCOL, FOLLOW_SEGMENT_MS } from "./protocol";
export type TurnInputFields = Omit<TurnInput, "protocol">;

export function turnInputIssue(fields: TurnInputFields): string | null {
  const parsed = TurnInput.safeParse({ protocol: DRIVER_PROTOCOL, ...fields });
  return parsed.success ? null : z.prettifyError(parsed.error);
}

export interface DriverBundle {
  sha12: string;
  driver: string;
  reportMcp: string;
}

export const DRIVER_DIST = fileURLToPath(new URL("../dist/", import.meta.url));

export function loadDriverBundle(dir = DRIVER_DIST): DriverBundle {
  const read = (name: string) => {
    try {
      return readFileSync(`${dir}/${name}`, "utf8");
    } catch (error) {
      throw new Error(`${dir}/${name} is missing; run bun run build:driver`, { cause: error });
    }
  };
  const driver = read("driver.mjs");
  const reportMcp = read("report-mcp.mjs");
  const sha12 = createHash("sha256").update("driver.mjs\0").update(driver).update("\0report-mcp.mjs\0").update(reportMcp).update("\0").digest("hex").slice(0, 12);
  return { sha12, driver, reportMcp };
}

export type FollowEnd =
  | { kind: "finished" }
  | { kind: "paused" }
  | { kind: "lost" }
  | { kind: "not_started" }
  | { kind: "protocol_mismatch"; detail: string }
  | { kind: "gone" }
  | { kind: "dropped"; error: unknown };

export interface FollowOptions {
  maxMs?: number;
  signal?: AbortSignal;
}

export interface DriverHost {
  install(): Promise<void>;
  putInput(turn: TurnId, input: TurnInputFields): Promise<{ sha256: string }>;
  /** The input the turn was handed, or null once the sandbox no longer has it. */
  input(turn: TurnId): Promise<TurnInput | null>;
  /** Idempotent: one driver per turn, ever. Only the driver's own answer is a result; a failed exec throws. */
  start(turn: TurnId): Promise<HostStart>;
  /** Calls `onLine` for each complete line after seq `after`, in order. */
  follow(turn: TurnId, after: number, onLine: (line: string) => void, opts?: FollowOptions): Promise<FollowEnd>;
  control(turn: TurnId, message: ControlMessage): Promise<void>;
  reap(turn: TurnId): Promise<ReapResult>;
  /** The whole log, through the file API: buffered exec keeps only 256 KiB. */
  readLog(turn: TurnId): Promise<string>;
  changes(turn: TurnId, baseSha: string, limits?: ChangeLimits): Promise<{ set: ChangeSet; containsBase: boolean }>;
  /** Runs a command once as the agent uid and resolves with its exit code. A failed exec throws, and the command may live on until stopCommand. */
  execCommand(id: CommandId, workspace: string, text: string, onData: (stream: "stdout" | "stderr", data: string) => void): Promise<number>;
  /** Resolves once no process carrying the command's marker runs and its id can never start in this sandbox; throws otherwise. A process that dropped the marker or is non-dumpable escapes (#57). */
  stopCommand(id: CommandId): Promise<void>;
}

/** Above the wall and the kill grace, so a resume and a slow API still see the exit. */
export const COMMAND_EXEC_TIMEOUT_MS = COMMAND_LIMITS.wallMs + 65_000;

type PlainEnd = Exclude<FollowEnd, { kind: "protocol_mismatch" | "dropped" }>;
const EXIT_TO_END = new Map<number, PlainEnd | "protocol_mismatch">([
  [FOLLOW_EXIT.finished, { kind: "finished" }],
  [FOLLOW_EXIT.paused, { kind: "paused" }],
  [FOLLOW_EXIT.lost, { kind: "lost" }],
  [FOLLOW_EXIT.notStarted, { kind: "not_started" }],
  [FOLLOW_EXIT.protocolMismatch, "protocol_mismatch"],
]);

const nonce = () => randomBytes(6).toString("hex");

export const isGone = hasEnded;

export interface DriverHostOptions {
  bundle?: DriverBundle;
  root?: string;
  credsRoot?: string;
  /** Records raw ACP frames to the turn's acp.jsonl, for fixtures. */
  record?: boolean;
}

export function driverHost(sandboxes: SandboxClient, sandboxId: SandboxId, opts: DriverHostOptions = {}): DriverHost {
  const root = opts.root ?? FACTORY_ROOT;
  let loaded: DriverBundle | undefined = opts.bundle;
  const bundle = () => (loaded ??= loadDriverBundle());
  const paths = (): BundlePaths => bundlePaths(root, bundle().sha12);
  const sh = (command: string) => sandboxes.execOrThrow(sandboxId, command);

  async function upload(path: string, data: string): Promise<string> {
    const draft = `${path}.${nonce()}`;
    await sandboxes.writeFile(sandboxId, draft, data);
    return draft;
  }

  async function install() {
    const b = paths();
    const present = await sandboxes.exec(sandboxId, `test -s ${q(b.driver)} && test -s ${q(b.reportMcp)}`);
    if (present.exitCode === 0) return;
    await sh(`install -d -m 0755 ${q(b.dir)} ${q(turnsDir(root))}`);
    const driver = await upload(b.driver, bundle().driver);
    const reportMcp = await upload(b.reportMcp, bundle().reportMcp);
    await sh(`chmod 0644 ${q(driver)} ${q(reportMcp)} && mv -f ${q(reportMcp)} ${q(b.reportMcp)} && mv -f ${q(driver)} ${q(b.driver)}`);
  }

  let installed: Promise<void> | undefined;
  async function invoke(...args: (string | number)[]) {
    installed ??= install().catch((error: unknown) => {
      installed = undefined;
      throw error;
    });
    await installed;
    return driverCommand(paths(), ...args);
  }

  async function lastJsonLine<T>(command: string, schema: { parse(v: unknown): T }): Promise<T> {
    const out = await sh(command);
    return schema.parse(JSON.parse(out.trim().split("\n").at(-1) ?? ""));
  }

  return {
    install,

    async putInput(turn, fields) {
      const t = turnPaths(root, turn);
      const bytes = JSON.stringify(TurnInput.parse({ protocol: 1, ...fields }));
      await sh(`install -d -m 0755 ${q(t.dir)} ${q(t.control)}`);
      const draft = await upload(t.input, bytes);
      await sh(`chmod 0644 ${q(draft)} && mv -f ${q(draft)} ${q(t.input)}`);
      return { sha256: createHash("sha256").update(bytes).digest("hex") };
    },

    async input(turn) {
      const path = turnPaths(root, turn).input;
      if ((await sandboxes.exec(sandboxId, `test -f ${q(path)}`)).exitCode !== 0) return null;
      return TurnInput.parse(JSON.parse(new TextDecoder().decode(await sandboxes.readFile(sandboxId, path))));
    },

    async start(turn) {
      try {
        return await lastJsonLine(`${opts.record ? "FACTORY_ACP_RECORD=1 " : ""}${await invoke("start", turn)}`, StartResultSchema);
      } catch (error) {
        if (isGone(error)) return { kind: "gone" };
        throw error;
      }
    },

    async follow(turn, after, onLine, { maxMs = FOLLOW_SEGMENT_MS, signal } = {}) {
      let partial = "";
      let stderr = "";
      try {
        const code = await sandboxes.execStream(sandboxId, await invoke("follow", turn, "--after", after, "--max-ms", maxMs), {
          timeoutMs: maxMs + 60_000,
          ...(signal ? { signal } : {}),
          onData(stream, data) {
            if (stream === "stderr") {
              stderr = (stderr + data).slice(-4_000);
              return;
            }
            const lines = (partial + data).split("\n");
            partial = lines.pop() ?? "";
            for (const line of lines) onLine(line);
          },
        });
        const end = EXIT_TO_END.get(code);
        if (end === "protocol_mismatch") return { kind: end, detail: stderr };
        if (end) return end;
        return { kind: "dropped", error: new Error(`follow exited ${code}: ${stderr}`) };
      } catch (error) {
        return isGone(error) ? { kind: "gone" } : { kind: "dropped", error };
      }
    },

    async control(turn, message) {
      const t = turnPaths(root, turn);
      const target = `${t.control}/${message.control_id}.json`;
      const draft = await upload(target, JSON.stringify(message));
      await sh(`mv -f ${q(draft)} ${q(target)}`);
    },

    async reap(turn) {
      return lastJsonLine(await invoke("reap", turn), ReapResultSchema);
    },

    async readLog(turn) {
      return new TextDecoder().decode(await sandboxes.readFile(sandboxId, turnPaths(root, turn).log));
    },

    async changes(turn, baseSha, limits = CHANGE_LIMITS) {
      const flags = ["--max-files", limits.maxFiles, "--max-bytes", limits.maxBytes, "--max-file-bytes", limits.maxFileBytes];
      const summary = await lastJsonLine(await invoke("changes", turn, baseSha, ...flags), ChangeSummary);
      if ("refused" in summary) throw new ChangeSetRefused(summary.refused);
      const set = ChangeSet.parse(JSON.parse(new TextDecoder().decode(await sandboxes.readFile(sandboxId, turnPaths(root, turn).changes))));
      if (set.baseSha !== baseSha || set.files.length !== summary.files) throw new Error(`changes.json for ${turn} does not match the command's summary`);
      return { set, containsBase: summary.contains_base };
    },

    async execCommand(id, workspace, text, onData) {
      const command = await invoke("exec-command", id, workspace, Buffer.from(text, "utf8").toString("base64"));
      return sandboxes.execStream(sandboxId, command, { timeoutMs: COMMAND_EXEC_TIMEOUT_MS, onData });
    },

    async stopCommand(id) {
      await sh(await invoke("stop-command", id));
    },
  };
}

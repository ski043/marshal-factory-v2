import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

type ExecEvent = { type: "output"; stream: "stdout" | "stderr"; data: string } | { type: "exit"; exit_code: number };

const notFound = (what: string) => Object.assign(new Error(`${what} not found`), { statusCode: 404 });
const LOCAL_GROUP = "sbg-local000000000000000";

/** util-linux `flock <fd>`, which the base image has and macOS lacks: a lock on an inherited descriptor outlives this process. */
const FLOCK_SHIM = `#!/usr/bin/env perl
use Fcntl ":flock";
open(my $fh, ">&=", $ARGV[0]) or die "flock: $!";
flock($fh, LOCK_EX) or die "flock: $!";
`;

function toolsPath(root: string): string {
  if (Bun.which("flock")) return process.env.PATH ?? "";
  mkdirSync(`${root}/.bin`);
  writeFileSync(`${root}/.bin/flock`, FLOCK_SHIM);
  chmodSync(`${root}/.bin/flock`, 0o755);
  return `${root}/.bin:${process.env.PATH ?? ""}`;
}

/** Like Render, an aborted exec leaves its command running. */
export class LocalSandboxApi {
  readonly root = mkdtempSync(`${tmpdir()}/local-sandbox-`);
  private readonly tools: Record<string, string> = { PATH: toolsPath(this.root) };
  readonly execs: string[] = [];
  readonly uploads: string[] = [];
  readonly created: string[] = [];
  private readonly env = new Map<string, Record<string, string>>();
  private readonly names = new Map<string, string | null>();
  private readonly children = new Set<ChildProcess>();
  private failExec = 0;

  constructor(private readonly baseEnv: Record<string, string> = {}) {}

  /** Fails like a dropped connection, before running anything. */
  dropNextExecs(n: number): void {
    this.failExec += n;
  }

  async create(input: { name?: string; env?: Record<string, string> }) {
    const id = `sbx-${randomBytes(10).toString("hex")}`;
    this.env.set(id, input.env ?? {});
    this.names.set(id, input.name ?? null);
    this.created.push(id);
    return this.view(id);
  }

  async get(sandboxId: string) {
    if (!this.env.has(sandboxId)) throw notFound(`sandbox ${sandboxId}`);
    return this.view(sandboxId);
  }

  async list(input: { status?: string[]; name?: string } = {}) {
    if (input.status && !input.status.includes("running")) return [];
    return [...this.env.keys()].filter((id) => input.name === undefined || this.names.get(id) === input.name).map((id) => ({ sandbox: this.view(id), cursor: id }));
  }

  async exec(sandboxId: string, command: string, _owner?: undefined, signal?: AbortSignal): Promise<AsyncIterable<ExecEvent>> {
    const env = this.env.get(sandboxId);
    if (!env) throw notFound(`sandbox ${sandboxId}`);
    this.execs.push(command);
    if (this.failExec > 0) {
      this.failExec--;
      throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
    }
    const child = spawn("bash", ["-c", command], { cwd: this.root, env: { ...process.env, ...this.tools, ...this.baseEnv, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    this.children.add(child);
    child.on("exit", () => this.children.delete(child));
    return events(child, signal);
  }

  async upload(sandboxId: string, path: string, data: string | Uint8Array) {
    if (!this.env.has(sandboxId)) throw notFound(`sandbox ${sandboxId}`);
    this.uploads.push(path);
    writeFileSync(path, data);
  }

  async download(sandboxId: string, path: string) {
    if (!this.env.has(sandboxId)) throw notFound(`sandbox ${sandboxId}`);
    try {
      const data = readFileSync(path);
      return { data: new Uint8Array(data), size: data.byteLength };
    } catch {
      throw notFound(path);
    }
  }

  async terminate(sandboxId: string) {
    this.env.delete(sandboxId);
    this.names.delete(sandboxId);
  }

  async listGroups() {
    return [{ sandboxGroup: { id: LOCAL_GROUP, isDefault: true }, cursor: LOCAL_GROUP }];
  }

  readonly snapshots = {
    create: async () => {
      throw new Error("LocalSandboxApi has no snapshots");
    },
    get: async () => {
      throw new Error("LocalSandboxApi has no snapshots");
    },
  };

  dispose(): void {
    for (const child of this.children) child.kill("SIGKILL");
    rmSync(this.root, { recursive: true, force: true });
  }

  private view(id: string) {
    return { id, name: this.names.get(id) ?? null, sandboxGroupId: LOCAL_GROUP, status: "running" as const, networkPolicy: { type: "allow-all" as const }, createdAt: null };
  }
}

/** Under bun-types, @types/node 26 types AbortSignal instances as `{}`. */
type Signal = { aborted: boolean; addEventListener(type: "abort", listener: () => void, opts: { once: boolean }): void };

async function* events(child: ChildProcess, abort?: AbortSignal): AsyncIterable<ExecEvent> {
  const signal = abort as unknown as Signal | undefined;
  const queue: ExecEvent[] = [];
  let wake: (() => void) | null = null;
  const push = (event: ExecEvent) => {
    queue.push(event);
    wake?.();
  };
  child.stdout?.setEncoding("latin1").on("data", (data: string) => push({ type: "output", stream: "stdout", data }));
  child.stderr?.setEncoding("latin1").on("data", (data: string) => push({ type: "output", stream: "stderr", data }));
  child.on("close", (code, sig) => push({ type: "exit", exit_code: code ?? (sig === "SIGKILL" ? 137 : 128) }));
  const aborted = new Promise<never>((_, reject) => {
    const fail = () => reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" }));
    if (signal?.aborted) fail();
    signal?.addEventListener("abort", fail, { once: true });
  });
  aborted.catch(() => {});
  for (;;) {
    const event = queue.shift();
    if (event) {
      yield event;
      if (event.type === "exit") return;
      continue;
    }
    await Promise.race([new Promise<void>((resolve) => (wake = resolve)), aborted]);
    wake = null;
  }
}

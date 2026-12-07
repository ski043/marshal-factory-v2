import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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

/** coreutils `timeout -k <grace> <seconds> <command…>`, which the base image has and macOS lacks. Exits 124 on the deadline. */
const TIMEOUT_SHIM = `#!/usr/bin/env perl
my ($grace, $wall, @command) = ($ARGV[0] eq "-k") ? @ARGV[1 .. $#ARGV] : (0, @ARGV);
my $pid = fork() // die "timeout: $!";
if ($pid == 0) { exec(@command) or die "timeout: $command[0]: $!"; }
my $timedOut = 0;
local $SIG{ALRM} = sub { $timedOut = 1; kill("TERM", $pid); alarm($grace) if $grace; $SIG{ALRM} = sub { kill("KILL", $pid) }; };
alarm($wall);
waitpid($pid, 0);
exit($timedOut ? 124 : ($? & 127 ? 128 + ($? & 127) : $? >> 8));
`;

const SHIMS = { flock: FLOCK_SHIM, timeout: TIMEOUT_SHIM } as const;

function toolsPath(root: string): string {
  const missing = Object.entries(SHIMS).filter(([tool]) => !Bun.which(tool));
  if (missing.length === 0) return process.env.PATH ?? "";
  mkdirSync(`${root}/.bin`, { recursive: true });
  for (const [tool, shim] of missing) {
    writeFileSync(`${root}/.bin/${tool}`, shim);
    chmodSync(`${root}/.bin/${tool}`, 0o755);
  }
  return `${root}/.bin:${process.env.PATH ?? ""}`;
}

type Registry = Record<string, { env: Record<string, string>; name: string | null }>;

/**
 * Like Render, an aborted exec leaves its command running. With `root`, the sandboxes live in that directory and in its
 * registry file, so a later process (the next Workflow task run) finds the same sandboxes and leaves them in place.
 */
export class LocalSandboxApi {
  readonly root: string;
  private readonly tools: Record<string, string>;
  readonly execs: string[] = [];
  readonly uploads: string[] = [];
  readonly created: string[] = [];
  private readonly env = new Map<string, Record<string, string>>();
  private readonly names = new Map<string, string | null>();
  private readonly children = new Set<ChildProcess>();
  private readonly registry: string | null;
  private failExec = 0;

  constructor(
    private readonly baseEnv: Record<string, string> = {},
    { root }: { root?: string } = {},
  ) {
    this.root = root ?? mkdtempSync(`${tmpdir()}/local-sandbox-`);
    mkdirSync(this.root, { recursive: true });
    this.tools = { PATH: toolsPath(this.root) };
    this.registry = root ? `${root}/sandboxes.json` : null;
  }

  /** Another process may have created or terminated a sandbox since this one last looked. */
  private load(): void {
    if (!this.registry) return;
    this.env.clear();
    this.names.clear();
    if (!existsSync(this.registry)) return;
    for (const [id, entry] of Object.entries(JSON.parse(readFileSync(this.registry, "utf8")) as Registry)) {
      this.env.set(id, entry.env);
      this.names.set(id, entry.name);
    }
  }

  private persist(): void {
    if (!this.registry) return;
    const entries: Registry = Object.fromEntries([...this.env].map(([id, env]) => [id, { env, name: this.names.get(id) ?? null }]));
    const draft = `${this.registry}.${process.pid}`;
    writeFileSync(draft, JSON.stringify(entries));
    renameSync(draft, this.registry);
  }

  /** Fails like a dropped connection, before running anything. */
  dropNextExecs(n: number): void {
    this.failExec += n;
  }

  async create(input: { name?: string; env?: Record<string, string> }) {
    this.load();
    const id = `sbx-${randomBytes(10).toString("hex")}`;
    this.env.set(id, input.env ?? {});
    this.names.set(id, input.name ?? null);
    this.created.push(id);
    this.persist();
    return this.view(id);
  }

  async get(sandboxId: string) {
    this.load();
    if (!this.env.has(sandboxId)) throw notFound(`sandbox ${sandboxId}`);
    return this.view(sandboxId);
  }

  async list(input: { status?: string[]; name?: string } = {}) {
    this.load();
    if (input.status && !input.status.includes("running")) return [];
    return [...this.env.keys()].filter((id) => input.name === undefined || this.names.get(id) === input.name).map((id) => ({ sandbox: this.view(id), cursor: id }));
  }

  async exec(sandboxId: string, command: string, _owner?: undefined, signal?: AbortSignal): Promise<AsyncIterable<ExecEvent>> {
    this.load();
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
    this.load();
    if (!this.env.has(sandboxId)) throw notFound(`sandbox ${sandboxId}`);
    this.uploads.push(path);
    writeFileSync(path, data);
  }

  async download(sandboxId: string, path: string) {
    this.load();
    if (!this.env.has(sandboxId)) throw notFound(`sandbox ${sandboxId}`);
    try {
      const data = readFileSync(path);
      return { data: new Uint8Array(data), size: data.byteLength };
    } catch {
      throw notFound(path);
    }
  }

  async terminate(sandboxId: string) {
    this.load();
    this.env.delete(sandboxId);
    this.names.delete(sandboxId);
    this.persist();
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

  /** Kills this process's execs. A shared `root` outlives the process; only a temporary one is removed. */
  dispose(): void {
    for (const child of this.children) child.kill("SIGKILL");
    if (!this.registry) rmSync(this.root, { recursive: true, force: true });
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

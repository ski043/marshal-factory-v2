import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname } from "node:path";
import type { SandboxCreateInput } from "@renderinc/sdk";
import type { SandboxApi, SandboxStatus } from "./api";
import { localSandboxRoot } from "./local-root";

type ExecEvent = { type: "output"; stream: "stdout" | "stderr"; data: string } | { type: "exit"; exit_code: number };

const notFound = (what: string) => Object.assign(new Error(`${what} not found`), { statusCode: 404 });
const GROUP = "sbg-local000000000000000";
const DEFAULT_IMAGE = "localhost/factory-sandbox-base:local";

type Entry = {
  name: string | null;
  container: string;
  groupId: string;
  networkPolicy: unknown;
  createdAt: string;
};

export interface PodmanSandboxOptions {
  /** Registry root shared by every process that must find the same sandboxes. Defaults to `localSandboxRoot(process.env)`. */
  root?: string;
  /** Image every sandbox starts from. A snapshot source is ignored: Podman sandboxes always start from this image. */
  image?: string;
  binary?: string;
  /** Container network. `host` (the default) lets a turn reach a dashboard on the host's loopback; egress is not filtered. */
  network?: string;
}

/**
 * `SandboxApi` over Podman containers, for running the factory on one machine.
 * A sandbox is a long-lived container (`sleep infinity` from the image); `exec`
 * is `podman exec`, uploads and downloads are `podman cp`. The registry is one
 * file per sandbox under `<root>/sandboxes`, so a later process (the next
 * Workflow task run) adopts the same sandboxes, mirroring `LocalSandboxApi`.
 * Snapshots do not exist: `get` answers `available` for any id (the caller
 * seeds the ready row it checks) and `create` throws, so snapshot builds stay
 * unregistered locally. Network policy is echoed back, not enforced.
 */
export class PodmanSandboxApi implements SandboxApi {
  readonly root: string;
  private readonly image: string;
  private readonly binary: string;
  private readonly network: string;
  private readonly entriesDir: string;

  constructor(opts: PodmanSandboxOptions = {}) {
    this.root = opts.root ?? localSandboxRoot(process.env);
    this.image = opts.image || process.env.FACTORY_SANDBOX_IMAGE || DEFAULT_IMAGE;
    this.binary = opts.binary ?? "podman";
    this.network = opts.network ?? "host";
    this.entriesDir = `${this.root}/sandboxes`;
    mkdirSync(this.entriesDir, { recursive: true });
  }

  private podman(args: string[]): string {
    const result = spawnSync(this.binary, args, { encoding: "utf8", env: process.env });
    if (result.error || result.status !== 0) {
      throw new Error(`podman ${args.slice(0, 2).join(" ")} failed: ${result.error?.message ?? result.stderr.trim()}`);
    }
    return result.stdout;
  }

  /** Another process may have created or terminated a sandbox since this one last looked. */
  private load(): Map<string, Entry> {
    const entries = new Map<string, Entry>();
    for (const file of readdirSync(this.entriesDir).filter((name) => name.endsWith(".json"))) {
      try {
        entries.set(file.slice(0, -".json".length), JSON.parse(readFileSync(`${this.entriesDir}/${file}`, "utf8")) as Entry);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    return entries;
  }

  private save(id: string, entry: Entry): void {
    const draft = `${this.entriesDir}/.${id}.${process.pid}`;
    writeFileSync(draft, JSON.stringify(entry));
    renameSync(draft, `${this.entriesDir}/${id}.json`);
  }

  private statusOf(container: string): SandboxStatus | null {
    const result = spawnSync(this.binary, ["inspect", "--format", "{{.State.Status}}", container], { encoding: "utf8", env: process.env });
    if (result.status !== 0) return null;
    const status = result.stdout.trim();
    if (status === "running") return "running";
    if (status === "created") return "creating";
    if (status === "paused") return "suspended";
    if (status === "exited" || status === "dead") return "errored";
    return "errored";
  }

  private view(id: string, entry: Entry): unknown {
    const status = this.statusOf(entry.container);
    if (status === null) throw notFound(`sandbox ${id}`);
    return {
      id,
      name: entry.name,
      sandboxGroupId: entry.groupId,
      status,
      networkPolicy: entry.networkPolicy,
      createdAt: entry.createdAt,
    };
  }

  async create(input: SandboxCreateInput) {
    const id = `sbx-${randomBytes(10).toString("hex")}`;
    const container = `factory-${id}`;
    const args = ["run", "-d", "--name", container, "--label", "factory-sandbox=1", "--network", this.network];
    for (const [key, value] of Object.entries(input.env ?? {})) args.push("-e", `${key}=${value}`);
    args.push(this.image);
    this.podman(args);
    const entry: Entry = {
      name: input.name ?? null,
      container,
      groupId: input.sandboxGroupId ?? GROUP,
      networkPolicy: input.networkPolicy ?? { type: "allow-all" },
      createdAt: new Date().toISOString(),
    };
    this.save(id, entry);
    return this.view(id, entry);
  }

  async get(sandboxId: string) {
    const entry = this.load().get(sandboxId);
    if (!entry) throw notFound(`sandbox ${sandboxId}`);
    return this.view(sandboxId, entry);
  }

  async list(input: { status?: SandboxStatus[]; name?: string; limit?: number; cursor?: string } = {}) {
    const entries = [...this.load().entries()].sort((a, b) => a[1].createdAt.localeCompare(b[1].createdAt));
    const page: { sandbox: unknown; cursor: string }[] = [];
    let past = input.cursor === undefined;
    for (const [id, entry] of entries) {
      if (!past) {
        past = id === input.cursor;
        continue;
      }
      if (input.name !== undefined && entry.name !== input.name) continue;
      let view: unknown;
      try {
        view = this.view(id, entry);
      } catch {
        continue;
      }
      if (input.status && !input.status.includes((view as { status: SandboxStatus }).status)) continue;
      page.push({ sandbox: view, cursor: id });
      if (input.limit !== undefined && page.length >= input.limit) break;
    }
    return page;
  }

  async exec(sandboxId: string, command: string, _owner?: undefined, signal?: AbortSignal): Promise<AsyncIterable<ExecEvent>> {
    const entry = this.load().get(sandboxId);
    if (!entry) throw notFound(`sandbox ${sandboxId}`);
    const child = spawn(this.binary, ["exec", entry.container, "bash", "-c", command], {
      cwd: this.root,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return events(child, signal);
  }

  async upload(sandboxId: string, path: string, data: string | Uint8Array) {
    const entry = this.load().get(sandboxId);
    if (!entry) throw notFound(`sandbox ${sandboxId}`);
    this.podman(["exec", entry.container, "install", "-d", dirname(path)]);
    const uploads = `${this.root}/.uploads`;
    mkdirSync(uploads, { recursive: true });
    const tmp = `${uploads}/${sandboxId}-${randomBytes(6).toString("hex")}`;
    try {
      writeFileSync(tmp, data);
      this.podman(["cp", tmp, `${entry.container}:${path}`]);
    } finally {
      rmSync(tmp, { force: true });
    }
  }

  async download(sandboxId: string, path: string) {
    const entry = this.load().get(sandboxId);
    if (!entry) throw notFound(`sandbox ${sandboxId}`);
    const downloads = `${this.root}/.downloads`;
    mkdirSync(downloads, { recursive: true });
    const tmp = `${downloads}/${sandboxId}-${randomBytes(6).toString("hex")}`;
    try {
      try {
        this.podman(["cp", `${entry.container}:${path}`, tmp]);
      } catch {
        throw notFound(path);
      }
      const data = readFileSync(tmp);
      return { data: new Uint8Array(data), size: data.byteLength };
    } finally {
      rmSync(tmp, { force: true });
    }
  }

  async terminate(sandboxId: string) {
    const entry = this.load().get(sandboxId);
    spawnSync(this.binary, ["rm", "-f", entry?.container ?? `factory-${sandboxId}`], { encoding: "utf8", env: process.env, stdio: "ignore" });
    rmSync(`${this.entriesDir}/${sandboxId}.json`, { force: true });
  }

  async listGroups() {
    return [{ sandboxGroup: { id: GROUP, isDefault: true, concurrencyLimit: 10 }, cursor: GROUP }];
  }

  readonly snapshots = {
    create: async () => {
      throw new Error("PodmanSandboxApi has no snapshots");
    },
    get: async (input: { sandboxGroupId: string; snapshotId: string }) => ({
      id: input.snapshotId,
      sandboxGroupId: input.sandboxGroupId,
      status: "available",
      sizeBytes: 0,
    }),
    delete: async () => {},
  };
}

/** A fresh registry root in the temp directory, for tests. */
export function podmanSandboxRoot(): string {
  return mkdtempSync(`${tmpdir()}/podman-sandbox-`);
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
    const fail = () => {
      child.kill("SIGKILL");
      reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" }));
    };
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

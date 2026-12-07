import type { TaskStarter } from "@factory/core";
import { type Fetch, GITHUB_API } from "@factory/github";
import { createDatabase, type Database, type SealingKeys, sealingKeysFrom } from "@factory/db";
import { createLens, LENS_LIMITS, type Lens, loadLensScript } from "@factory/driver/lens";
import { localWorkflowsRequested, renderSandboxApi, renderTasks, resolveWorkspaceId, workflowSlug } from "@factory/sandbox";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type pg from "pg";
import { lensReads, type LensReads } from "./lens/reads";
import { createHub, type JobHub } from "./live/hub";
import { LLM_LIMITS, type LlmProxyDeps, noOpenCalls } from "./llm/proxy";

/** Below checkHealth's outer deadline, so the driver retires a stalled connection before the probe gives up on it. */
export const DRIVER_TIMEOUT_MS = 1_500;

let database: Database | undefined;

function env(name: "DATABASE_URL" | "RENDER_API_KEY" | "ANTHROPIC_API_KEY"): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

export function db(): Database {
  database ??= createDatabase(env("DATABASE_URL"));
  return database;
}

// Next can load this module more than once per process; the LISTEN connection must stay one per process.
const shared = globalThis as typeof globalThis & { factoryHub?: JobHub };

export function hub(): JobHub {
  shared.factoryHub ??= createHub(env("DATABASE_URL"));
  return shared.factoryHub;
}

let starter: Promise<TaskStarter> | undefined;

export function tasks(): Promise<TaskStarter> {
  const apiKey = env("RENDER_API_KEY");
  starter ??= workflowSlug(apiKey, process.env).then((slug) => renderTasks(apiKey, slug, { localDev: localWorkflowsRequested(process.env) }));
  starter.catch(() => {
    starter = undefined;
  });
  return starter;
}

let sandboxLens: Promise<Lens> | undefined;

/** `next start` runs in apps/web, and a bundled module has no stable import.meta.url. */
export function lensDist(cwd = process.cwd()): string {
  const candidates = [join(cwd, "packages/driver/dist"), join(cwd, "../../packages/driver/dist")];
  const found = candidates.find((dir) => existsSync(join(dir, "lens.mjs")));
  if (!found) throw new Error(`lens.mjs is in none of ${candidates.join(", ")}; run bun run build:driver`);
  return found;
}

export function lens(): Promise<Lens> {
  const apiKey = env("RENDER_API_KEY");
  sandboxLens ??= resolveWorkspaceId(apiKey, process.env.RENDER_WORKSPACE_ID).then((workspace) =>
    createLens(renderSandboxApi(apiKey, workspace), { clock: () => new Date(), script: () => loadLensScript(lensDist()) }),
  );
  sandboxLens.catch(() => {
    sandboxLens = undefined;
  });
  return sandboxLens;
}

const sharedReads = globalThis as typeof globalThis & { factoryLensReads?: LensReads };

export function reads(): LensReads {
  sharedReads.factoryLensReads ??= lensReads({ now: Date.now, cacheMs: LENS_LIMITS.cacheMs, concurrent: LENS_LIMITS.concurrent });
  return sharedReads.factoryLensReads;
}

export const sealingKey = (): SealingKeys => sealingKeysFrom(process.env);

// pg reads query_timeout per query (lib/client.js) and destroys the client on release, but @types/pg leaves it off QueryConfig.
const PING: pg.QueryConfig & { query_timeout: number } = { text: "select 1", query_timeout: DRIVER_TIMEOUT_MS };

export const pingDatabase = (pool: pg.Pool) => pool.query(PING);

let llm: LlmProxyDeps | undefined;

export function llmProxyDeps(): LlmProxyDeps {
  llm ??= {
    db: db().db,
    key: sealingKey(),
    anthropicKey: env("ANTHROPIC_API_KEY"),
    upstream: "https://api.anthropic.com",
    fetch,
    limits: LLM_LIMITS,
    clock: () => new Date(),
    newId: randomUUID,
    log: (msg, fields = {}) => console.error(JSON.stringify({ level: "info", component: "llm", msg, ...fields })),
    openCalls: noOpenCalls(),
  };
  return llm;
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * The verify harness serves a fake GitHub on a loopback port. FACTORY_LOCAL_GITHUB_API_URL reaches it only off Render, with local
 * workflows requested, and at a loopback address, so a stray value on a deploy leaves the dashboard on api.github.com.
 */
export function gitHubFetch(env: Record<string, string | undefined>, fetchFn: Fetch = fetch): Fetch {
  const local = env.FACTORY_LOCAL_GITHUB_API_URL;
  if (!local || !localWorkflowsRequested(env) || !LOOPBACK.has(new URL(local).hostname)) return fetchFn;
  const base = local.replace(/\/$/, "");
  return (url, init) => fetchFn(url.startsWith(GITHUB_API) ? base + url.slice(GITHUB_API.length) : url, init);
}

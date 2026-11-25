import { RepoFullName, type TaskStarter } from "@factory/core";
import { createDatabase, type Database, type SealingKeys, sealingKeysFrom } from "@factory/db";
import { localWorkflowsRequested, renderTasks, workflowSlug } from "@factory/sandbox";
import { Redis } from "ioredis";
import type pg from "pg";
import { createHub, type JobHub } from "./live/hub";

/** Below checkHealth's outer deadline, so the driver retires a stalled connection before the probe gives up on it. */
export const DRIVER_TIMEOUT_MS = 1_500;

let database: Database | undefined;
let kv: Redis | undefined;

function env(name: "DATABASE_URL" | "KV_URL" | "RENDER_API_KEY" | "FACTORY_DEMO_REPO"): string {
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

export const demoRepo = () => RepoFullName.parse(env("FACTORY_DEMO_REPO"));

export const sealingKey = (): SealingKeys => sealingKeysFrom(process.env);

export function keyValue(): Redis {
  kv ??= createKeyValue(env("KV_URL"));
  return kv;
}

export function createKeyValue(url: string): Redis {
  const client = new Redis(url, { maxRetriesPerRequest: 1, socketTimeout: DRIVER_TIMEOUT_MS });
  client.on("error", (error) => console.error(JSON.stringify({ level: "warn", msg: "key value connection failed", error: error.message })));
  return client;
}

// pg reads query_timeout per query (lib/client.js) and destroys the client on release, but @types/pg leaves it off QueryConfig.
const PING: pg.QueryConfig & { query_timeout: number } = { text: "select 1", query_timeout: DRIVER_TIMEOUT_MS };

export const pingDatabase = (pool: pg.Pool) => pool.query(PING);

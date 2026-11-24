import { createDatabase, type Database } from "@factory/db";
import { Redis } from "ioredis";
import type pg from "pg";

/** Below checkHealth's outer deadline, so the driver retires a stalled connection before the probe gives up on it. */
export const DRIVER_TIMEOUT_MS = 1_500;

let database: Database | undefined;
let kv: Redis | undefined;

function env(name: "DATABASE_URL" | "KV_URL"): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

export function db(): Database {
  database ??= createDatabase(env("DATABASE_URL"));
  return database;
}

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

import { createDatabase, type Database } from "@factory/db";
import { Redis } from "ioredis";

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
  if (!kv) {
    kv = new Redis(env("KV_URL"), { maxRetriesPerRequest: 1 });
    kv.on("error", (error) => console.error(JSON.stringify({ level: "warn", msg: "key value connection failed", error: error.message })));
  }
  return kv;
}

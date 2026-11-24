// Adapted from render-examples/software-factory (MIT, © 2026 Render Services, Inc.), app/db/pool.ts@21ce196
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema";

export type Db = NodePgDatabase<typeof schema>;
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
/** Anything reads run on: the pool or an open transaction. */
export type Queryable = Db | Tx;

export interface Database {
  db: Db;
  pool: pg.Pool;
  end(): Promise<void>;
}

export function createDatabase(connectionString: string, max = 5): Database {
  // A forgotten open transaction would hold back readJob's xmin gate for every reader.
  const pool = new pg.Pool({ connectionString, max, connectionTimeoutMillis: 10_000, idle_in_transaction_session_timeout: 30_000 });
  pool.on("error", (error) => console.error(JSON.stringify({ level: "warn", msg: "idle database connection failed", error: error.message })));
  return { db: drizzle({ client: pool, schema }), pool, end: () => pool.end() };
}

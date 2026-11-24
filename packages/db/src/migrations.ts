import { sql } from "drizzle-orm";
import type { Queryable } from "./pool";

export async function migrationCount(db: Queryable): Promise<number> {
  const { rows } = await db.execute<{ n: number }>(sql`select count(*)::int as n from drizzle.__drizzle_migrations`);
  return rows[0]?.n ?? 0;
}

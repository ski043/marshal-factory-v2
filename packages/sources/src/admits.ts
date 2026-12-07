import { jobIdOf } from "@factory/core";
import { type Queryable, schema } from "@factory/db";
import { eq } from "drizzle-orm";
import type { SourceEvent } from "./events";

/** Whether an event is worth a Workflow task start. It reads only the database, so the web app runs it on every delivery. */
export async function admits(db: Queryable, event: SourceEvent): Promise<boolean> {
  if (event.kind !== "file") return false;
  const [filed] = await db.select({ id: schema.jobs.id }).from(schema.jobs).where(eq(schema.jobs.id, jobIdOf(event.ref))).limit(1);
  return !filed;
}

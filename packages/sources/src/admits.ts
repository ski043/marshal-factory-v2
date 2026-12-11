import { jobIdOf } from "@factory/core";
import { type Queryable, schema } from "@factory/db";
import { eq } from "drizzle-orm";
import type { SourceEvent } from "./events";

/** Whether an event is worth a Workflow task start. It reads only the database, so the web app runs it on every delivery. */
export async function admits(db: Queryable, event: SourceEvent): Promise<boolean> {
  if (event.kind === "ignore") return false;
  const [job] = await db.select({ stage: schema.jobs.stage }).from(schema.jobs).where(eq(schema.jobs.id, jobIdOf(event.ref))).limit(1);
  switch (event.kind) {
    case "file":
      return !job || job.stage === "failed";
    case "stop":
      return job !== undefined && job.stage !== "failed" && job.stage !== "merged";
    case "answer":
      return job?.stage === "waiting";
  }
}

import { AttemptNumber, JobId, NOTE_MAX, type TaskStarter } from "@factory/core";
import { type Db, schema, submitIntent } from "@factory/db";
import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { opsPrincipal } from "./question";

export const SmokeRetryInput = z.strictObject({
  job: JobId,
  note: z.string().max(NOTE_MAX).nullable().default(null),
  /** The attempt the caller saw fail; the job's current attempt when left out. */
  from: AttemptNumber.optional(),
  requestId: z.uuid().default(() => randomUUID()),
});

/** Records Retry job as the bound owner, the same submitIntent call the page will make (P3-6). */
export async function smokeRetry(db: Db, tasks: TaskStarter, input: z.output<typeof SmokeRetryInput>) {
  const [row] = await db.select({ attempt: schema.jobs.attempt }).from(schema.jobs).where(eq(schema.jobs.id, input.job));
  if (!row) throw new Error(`job ${input.job} was never claimed`);
  const from = input.from ?? AttemptNumber.parse(row.attempt);
  const result = await submitIntent(db, async () => tasks, await opsPrincipal(db), input.job, { kind: "retry_job", from, note: input.note, requestId: input.requestId });
  return { job: input.job, from, requestId: input.requestId, ...result };
}

import { AttemptNumber, JobId, NOTE_MAX, type TaskStarter } from "@factory/core";
import { type Db, schema, submitIntent } from "@factory/db";
import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { JOB_CRASH_POINTS } from "../job/crash";
import { opsPrincipal } from "./question";

export const SmokeRetryInput = z.strictObject({
  job: JobId,
  note: z.string().max(NOTE_MAX).nullable().default(null),
  from: AttemptNumber.optional(),
  crashAt: z.enum(JOB_CRASH_POINTS).optional(),
  requestId: z.uuid().default(() => randomUUID()),
});

export async function smokeRetry(db: Db, tasks: TaskStarter, input: z.output<typeof SmokeRetryInput>) {
  const [row] = await db.select({ attempt: schema.jobs.attempt }).from(schema.jobs).where(eq(schema.jobs.id, input.job));
  if (!row) throw new Error(`job ${input.job} was never claimed`);
  const from = input.from ?? AttemptNumber.parse(row.attempt);
  const starter = input.crashAt ? withCrashAt(tasks, input.crashAt) : tasks;
  const result = await submitIntent(db, async () => starter, await opsPrincipal(db), input.job, { kind: "retry_job", from, note: input.note, requestId: input.requestId });
  return { job: input.job, from, requestId: input.requestId, ...result };
}

/** The intent's kick carries the crash point under the kick's own key, so the reactor run it starts is the one that dies. Render's retries die there too, and the next wake converges. */
function withCrashAt(tasks: TaskStarter, crashAt: string): TaskStarter {
  return { ...tasks, start: (task, args, key) => tasks.start(task, task === "advanceJob" ? [{ ...(args[0] as object), ops: { crashAt } }, ...args.slice(1)] : args, key) };
}

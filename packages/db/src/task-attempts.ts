import { type TaskAttempt, taskAttempt, type TaskName } from "@factory/core";
import { sql } from "drizzle-orm";
import type { Queryable } from "./pool";

/**
 * Counts this attempt of a Render task run and says whether it is the last. A run with no id runs in-process, where
 * nothing retries it, so every attempt is the last.
 */
export async function beginTaskAttempt(db: Queryable, task: TaskName, runId: string | undefined): Promise<TaskAttempt> {
  if (!runId) return { runId: "local", last: true };
  const { rows } = await db.execute<{ attempts: number }>(sql`
    insert into task_attempts (run_id) values (${runId})
    on conflict (run_id) do update set attempts = task_attempts.attempts + 1, last_at = now()
    returning attempts`);
  const n = rows[0]?.attempts;
  if (n === undefined) throw new Error(`no attempt count for run ${runId}`);
  return taskAttempt(task, runId, n);
}

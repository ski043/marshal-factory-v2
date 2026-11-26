import { TASK_ATTEMPT_RETENTION_MS, type TaskAttempt, taskAttempt, type TaskName } from "@factory/core";
import { sql } from "drizzle-orm";
import type { Queryable } from "./pool";

/** Deletes the counts of runs Render can no longer retry. Reconcile runs it hourly. */
export async function pruneTaskAttempts(db: Queryable): Promise<number> {
  const { rowCount } = await db.execute(sql`delete from task_attempts where last_at < now() - make_interval(secs => ${TASK_ATTEMPT_RETENTION_MS / 1_000})`);
  return rowCount ?? 0;
}

export async function beginTaskAttempt(db: Queryable, task: TaskName, runId: string | undefined): Promise<TaskAttempt> {
  if (!runId) return { runId: "local", last: true };
  const began = performance.now();
  const { rows } = await db.execute<{ attempts: number }>(sql`
    insert into task_attempts (run_id) values (${runId})
    on conflict (run_id) do update set attempts = task_attempts.attempts + 1, last_at = now()
    returning attempts`);
  const n = rows[0]?.attempts;
  if (n === undefined) throw new Error(`no attempt count for run ${runId}`);
  console.info(`task_attempt.begin ms=${Math.round(performance.now() - began)}`);
  return taskAttempt(task, runId, n);
}

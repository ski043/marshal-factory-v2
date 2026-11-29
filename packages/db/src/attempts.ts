import { type AttemptNumber, attemptBranch, type JobId, type RetryRecord, retryMoveId, type SandboxId } from "@factory/core";
import { attemptStarted } from "@factory/events";
import { and, eq, sql } from "drizzle-orm";
import type { Db, Tx } from "./pool";
import { attempts, jobs } from "./schema";
import { moveStage } from "./stage";
import { insertEvents } from "./store";
import { attemptStream } from "./streams";
import { wakeJob } from "./wakes";

export async function openAttempt(tx: Tx, job: JobId, attempt: AttemptNumber, retry: RetryRecord | null, source: string): Promise<{ version: number } | "already"> {
  if ((attempt === 1) !== (retry === null)) throw new Error(`attempt ${attempt} of ${job} ${retry ? "cannot carry" : "needs"} a retry record`);
  const [started] = await insertEvents(tx, attemptStream(job, attempt), [{ type: attemptStarted, source, payload: retry ? { retry } : {}, idempotencyKey: `attempt-started:${job}#${attempt}` }]);
  if (!started?.inserted) return "already";
  if (retry) {
    const [row] = await tx.select({ key: jobs.key, now: sql<Date | string>`now()` }).from(jobs).where(eq(jobs.id, job));
    const move = await moveStage(tx, job, { stage: "queued", at: new Date(row!.now), eventId: retryMoveId(job, attempt), branch: attemptBranch(row!.key, attempt) }, source);
    if (move.outcome !== "apply") throw new Error(`attempt ${attempt} of ${job} cannot start: ${move.reason}`);
    await wakeJob(tx, job);
  }
  return { version: started.streamVersion };
}

export interface AttemptSandbox {
  attempt: AttemptNumber;
  sandboxId: SandboxId;
  workspace: string;
  base: string;
}

/** The attempt's sandbox as the Lens reads it: the current attempt unless one is named, or null when it has no prepared sandbox. */
export async function lensSlotOf(db: Db, job: JobId, attempt?: AttemptNumber): Promise<AttemptSandbox | null> {
  const n = attempt ?? sql<number>`(select ${jobs.attempt} from ${jobs} where ${jobs.id} = ${job})`;
  const [row] = await db
    .select({ n: attempts.n, sandboxId: attempts.sandboxId, workspace: attempts.workspacePath, base: attempts.baseSha })
    .from(attempts)
    .where(and(eq(attempts.job, job), eq(attempts.n, n)));
  if (!row?.sandboxId || !row.workspace || !row.base) return null;
  return { attempt: row.n as AttemptNumber, sandboxId: row.sandboxId, workspace: row.workspace, base: row.base };
}

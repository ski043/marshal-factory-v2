import { AttemptNumber, type Cause, type JobId, type JobProgress, OUTCOMES, type PrRetry, type SandboxId, type SandboxSlot, type TurnId, type TurnView } from "@factory/core";
import {
  jobStageChanged,
  prDispatched,
  prFailed,
  prOpened,
  prRetryRequested,
  sandboxAttached,
  sandboxReleased,
  sandboxReserved,
  turnDispatched,
  turnEnded,
  turnRequested,
  turnStarted,
} from "@factory/events";
import { eq } from "drizzle-orm";
import { sandboxNameOf } from "./jobs";
import type { Db } from "./pool";
import { readStream } from "./read";
import { jobs, jobWakes } from "./schema";
import { insertEvents, VersionConflict } from "./store";
import { attemptStream, jobStream } from "./streams";
import { wakeJob } from "./wakes";

export type JobFact = { kind: "sandbox_released"; sandboxId: SandboxId };

export function loadJobProgress(db: Db, job: JobId): Promise<JobProgress> {
  return db.transaction(
    async (tx) => {
      const [row] = await tx.select({ stage: jobs.stage, stageAt: jobs.stageAt, attempt: jobs.attempt }).from(jobs).where(eq(jobs.id, job));
      if (!row) throw new Error(`job ${job} was never claimed`);
      const attempt = AttemptNumber.parse(row.attempt);
      const [wake] = await tx.select({ version: jobWakes.version }).from(jobWakes).where(eq(jobWakes.job, job));

      let jobVersion = 0;
      let stageCause: Cause | null = null;
      let released = false;
      const prRetries: PrRetry[] = [];
      for (const fact of await readStream(tx, jobStream(job), 0, 10_000)) {
        jobVersion = fact.streamVersion;
        if (fact.type === jobStageChanged.type) stageCause = jobStageChanged.payload.parse(fact.payload).cause;
        else if (fact.type === sandboxReleased.type) released ||= sandboxReleased.payload.parse(fact.payload).attempt === attempt;
        else if (fact.type === prRetryRequested.type) {
          const { turn_id, request_id } = prRetryRequested.payload.parse(fact.payload);
          prRetries.push({ requestId: request_id, turn: turn_id, seq: fact.seq });
        }
      }

      let attemptVersion = 0;
      let sandbox: SandboxSlot = { state: "none", name: sandboxNameOf(job, attempt) };
      const turns = new Map<TurnId, TurnView>();
      const update = (id: TurnId, change: Partial<TurnView>) => {
        const turn = turns.get(id);
        if (turn) turns.set(id, { ...turn, ...change });
      };
      for (const fact of await readStream(tx, attemptStream(job, attempt), 0, 10_000)) {
        attemptVersion = fact.streamVersion;
        switch (fact.type) {
          case sandboxReserved.type:
            sandbox = { state: "reserved", name: sandboxReserved.payload.parse(fact.payload).name };
            break;
          case sandboxAttached.type: {
            const { name, sandbox_id } = sandboxAttached.payload.parse(fact.payload);
            sandbox = { state: "attached", name, sandboxId: sandbox_id };
            break;
          }
          case turnRequested.type: {
            const { turn_id, n } = turnRequested.payload.parse(fact.payload);
            turns.set(turn_id, { id: turn_id, n, state: "pending", dispatch: null, pr: "none", prDispatchSeq: null });
            break;
          }
          case turnDispatched.type: {
            const { turn_id, generation, run_id } = turnDispatched.payload.parse(fact.payload);
            if (generation > (turns.get(turn_id)?.dispatch?.generation ?? 0)) update(turn_id, { dispatch: { generation, runId: run_id } });
            break;
          }
          case turnStarted.type:
            update(turnStarted.payload.parse(fact.payload).turn_id, { state: "running" });
            break;
          case turnEnded.type: {
            const { turn_id, outcome } = turnEnded.payload.parse(fact.payload);
            update(turn_id, { state: OUTCOMES[outcome].state });
            break;
          }
          case prDispatched.type:
            update(prDispatched.payload.parse(fact.payload).turn_id, { pr: "dispatched", prDispatchSeq: fact.seq });
            break;
          case prOpened.type:
            update(prOpened.payload.parse(fact.payload).turn_id, { pr: "opened" });
            break;
          case prFailed.type:
            update(prFailed.payload.parse(fact.payload).turn_id, { pr: "failed" });
            break;
        }
      }

      const views = [...turns.values()];
      return {
        job: { id: job, stage: row.stage, stageAt: row.stageAt, stageCause, version: jobVersion },
        wake: { version: wake?.version ?? 0 },
        attempt: { n: attempt, version: attemptVersion, sandbox, released, turns: views },
        live: views.find((t) => t.state === "pending" || t.state === "running") ?? null,
        intents: { prRetries },
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

/**
 * The only writer of reactor facts. One transaction: append on the job stream at the loaded head (else "conflict"),
 * keyed so a repeat returns "already", and wake the job. The caller reloads on "conflict".
 */
export async function recordJobFact(db: Db, p: JobProgress, fact: JobFact): Promise<"recorded" | "already" | "conflict"> {
  const stream = jobStream(p.job.id);
  const event = {
    type: sandboxReleased,
    source: "workflows",
    payload: { attempt: p.attempt.n, sandbox_id: fact.sandboxId },
    idempotencyKey: `sandbox-released:${p.job.id}#${p.attempt.n}`,
  };
  try {
    return await db.transaction(async (tx) => {
      const [row] = await insertEvents(tx, stream, [event], { expectedVersion: p.job.version });
      if (!row?.inserted) return "already";
      await wakeJob(tx, p.job.id);
      return "recorded";
    });
  } catch (error) {
    if (error instanceof VersionConflict && error.stream === stream) return "conflict";
    throw error;
  }
}

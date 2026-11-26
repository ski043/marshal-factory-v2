import {
  type Answer,
  AttemptNumber,
  attemptBranch,
  type JobId,
  type JobProgress,
  OUTCOMES,
  type PrRetry,
  type QuestionId,
  type SandboxId,
  type SandboxSlot,
  type StoredCause,
  type TurnId,
  type TurnView,
} from "@factory/core";
import {
  answerRecorded,
  jobStageChanged,
  prDispatched,
  prRetryRequested,
  sandboxAttached,
  sandboxReleased,
  sandboxReserved,
  turnDispatched,
  turnEnded,
  turnRequested,
  turnStarted,
} from "@factory/events";
import { desc, eq } from "drizzle-orm";
import { sandboxNameOf } from "./jobs";
import { type PrState, prStateOf } from "./pr";
import type { Db } from "./pool";
import { questionOf } from "./question";
import { readStream } from "./read";
import { otherLiveJobs } from "./requests";
import { events, jobs, jobWakes } from "./schema";
import { insertEvents, VersionConflict } from "./store";
import { attemptStream, jobStream, turnStream } from "./streams";
import { wakeJob } from "./wakes";

const PR_VIEW = { none: "none", in_flight: "dispatched", failed: "failed", opened: "opened" } as const satisfies Record<PrState, TurnView["pr"]>;

export type JobFact = { kind: "sandbox_released"; sandboxId: SandboxId };

export function loadJobProgress(db: Db, job: JobId, maxRunning: number): Promise<JobProgress> {
  return db.transaction(
    async (tx) => {
      const [row] = await tx
        .select({ key: jobs.key, title: jobs.title, task: jobs.task, stage: jobs.stage, stageAt: jobs.stageAt, attempt: jobs.attempt, question: jobs.question })
        .from(jobs)
        .where(eq(jobs.id, job));
      if (!row) throw new Error(`job ${job} was never claimed`);
      const attempt = AttemptNumber.parse(row.attempt);
      const [wake] = await tx.select({ version: jobWakes.version }).from(jobWakes).where(eq(jobWakes.job, job));

      let jobVersion = 0;
      let stageCause: StoredCause | null = null;
      let released = false;
      const prRetries: PrRetry[] = [];
      const answers = new Map<QuestionId, Answer>();
      for (const fact of await readStream(tx, jobStream(job), 0, 10_000)) {
        jobVersion = fact.streamVersion;
        if (fact.type === jobStageChanged.type) stageCause = jobStageChanged.payload.parse(fact.payload).cause;
        else if (fact.type === sandboxReleased.type) released ||= sandboxReleased.payload.parse(fact.payload).attempt === attempt;
        else if (fact.type === prRetryRequested.type) {
          const { turn_id, request_id } = prRetryRequested.payload.parse(fact.payload);
          prRetries.push({ requestId: request_id, turn: turn_id, seq: fact.seq });
        } else if (fact.type === answerRecorded.type) {
          const { question_id, option, text, by } = answerRecorded.payload.parse(fact.payload);
          answers.set(question_id, { questionId: question_id, option, text, by });
        }
      }

      let attemptVersion = 0;
      let sandbox: SandboxSlot = { state: "none", name: sandboxNameOf(job, attempt) };
      const turns = new Map<TurnId, TurnView>();
      const update = (id: TurnId, change: Partial<TurnView>) => {
        const turn = turns.get(id);
        if (turn) turns.set(id, { ...turn, ...change });
      };
      const facts = await readStream(tx, attemptStream(job, attempt), 0, 10_000);
      for (const fact of facts) {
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
            turns.set(turn_id, { id: turn_id, n, state: "pending", dispatch: null, lastFactAt: fact.createdAt, pr: "none", prDispatchSeq: null });
            break;
          }
          case turnDispatched.type: {
            const { turn_id, generation, run_id } = turnDispatched.payload.parse(fact.payload);
            if (generation > (turns.get(turn_id)?.dispatch?.generation ?? 0)) update(turn_id, { dispatch: { generation, runId: run_id }, lastFactAt: fact.createdAt });
            break;
          }
          case turnStarted.type:
            update(turnStarted.payload.parse(fact.payload).turn_id, { state: "running", lastFactAt: fact.createdAt });
            break;
          case turnEnded.type: {
            const { turn_id, outcome } = turnEnded.payload.parse(fact.payload);
            update(turn_id, { state: OUTCOMES[outcome].state });
            break;
          }
          case prDispatched.type:
            update(prDispatched.payload.parse(fact.payload).turn_id, { prDispatchSeq: fact.seq });
            break;
        }
      }

      const liveId = [...turns.values()].find((t) => t.state === "pending" || t.state === "running")?.id;
      const [head] = liveId ? await tx.select({ at: events.createdAt }).from(events).where(eq(events.stream, turnStream(liveId))).orderBy(desc(events.streamVersion)).limit(1) : [];
      const views = [...turns.values()].map((t) => ({
        ...t,
        lastFactAt: t.id === liveId && head && head.at > t.lastFactAt ? head.at : t.lastFactAt,
        pr: PR_VIEW[prStateOf(facts, t.id)],
      }));
      const live = views.find((t) => t.id === liveId) ?? null;
      return {
        job: { id: job, task: row.task ?? row.title, branch: attemptBranch(row.key, attempt), stage: row.stage, stageAt: row.stageAt, stageCause, version: jobVersion },
        wake: { version: wake?.version ?? 0 },
        attempt: { n: attempt, version: attemptVersion, sandbox, released, turns: views },
        live,
        question: row.stage === "waiting" ? questionOf(row.question) : null,
        intents: { prRetries, answers },
        capacity: { otherLiveJobs: await otherLiveJobs(tx, job), max: maxRunning },
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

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

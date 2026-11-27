import {
  type Answer,
  AttemptNumber,
  attemptBranch,
  type ControlFact,
  type ControlId,
  type ControlState,
  type JobId,
  type JobProgress,
  OUTCOMES,
  type PrRetry,
  type QuestionId,
  type SandboxId,
  type SandboxSlot,
  settleMoveId,
  type StoredCause,
  type TurnId,
  type TurnView,
} from "@factory/core";
import {
  answerRecorded,
  controlDelivered,
  controlReceived,
  controlRequested,
  controlSettled,
  jobStageChanged,
  promptSent,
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
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { sandboxNameOf } from "./jobs";
import { type PrState, prStateOf } from "./pr";
import type { Db, Queryable } from "./pool";
import { questionOf } from "./question";
import { readStream, streamHead } from "./read";
import { jobsAhead } from "./requests";
import { events, jobs, jobWakes } from "./schema";
import { moveStage } from "./stage";
import { insertEvents, type NewEvent, VersionConflict } from "./store";
import { attemptStream, jobStream, turnStream } from "./streams";
import { wakeJob } from "./wakes";

const PR_VIEW = { none: "none", in_flight: "dispatched", failed: "failed", opened: "opened" } as const satisfies Record<PrState, TurnView["pr"]>;

export type JobFact = { kind: "sandbox_released"; sandboxId: SandboxId } | { kind: "control_delivered"; control: ControlId; turn: TurnId } | ControlFact;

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
      const controls = new Map<ControlId, ControlState>();
      const changeControl = (id: ControlId, change: Partial<ControlState>) => {
        const control = controls.get(id);
        if (control) controls.set(id, { ...control, ...change });
      };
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
        } else if (fact.type === controlRequested.type) {
          const { control_id, kind, text, reason } = controlRequested.payload.parse(fact.payload);
          controls.set(control_id, { id: control_id, kind, text, reason, requestedAt: fact.createdAt, delivered: null, settled: null });
        } else if (fact.type === controlDelivered.type) {
          const { control_id, turn_id } = controlDelivered.payload.parse(fact.payload);
          changeControl(control_id, { delivered: { turn: turn_id, at: fact.createdAt } });
        } else if (fact.type === controlSettled.type) {
          const { control_id, result } = controlSettled.payload.parse(fact.payload);
          changeControl(control_id, { settled: result });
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
            const { turn_id, n, cause = { kind: "start" } } = turnRequested.payload.parse(fact.payload);
            turns.set(turn_id, { id: turn_id, n, state: "pending", dispatch: null, requestedAt: fact.createdAt, lastFactAt: fact.createdAt, pr: "none", prDispatchSeq: null, prRunId: null, cause, controls: [], lastSteerPromptSeq: null });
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
          case prDispatched.type: {
            const { turn_id, run_id } = prDispatched.payload.parse(fact.payload);
            update(turn_id, { prDispatchSeq: fact.seq, prRunId: run_id });
            break;
          }
        }
      }

      const liveId = [...turns.values()].find((t) => t.state === "pending" || t.state === "running")?.id;
      const [head] = liveId ? await tx.select({ at: events.createdAt }).from(events).where(eq(events.stream, turnStream(liveId))).orderBy(desc(events.streamVersion)).limit(1) : [];
      const steering = await steeringOf(tx, [...turns.keys()]);
      const views = [...turns.values()].map((t) => ({
        ...t,
        lastFactAt: t.id === liveId && head && head.at > t.lastFactAt ? head.at : t.lastFactAt,
        pr: PR_VIEW[prStateOf(facts, t.id)],
        ...steering.get(t.id),
      }));
      const all = [...controls.values()];
      const live = views.find((t) => t.id === liveId) ?? null;
      return {
        job: { id: job, task: row.task ?? row.title, branch: attemptBranch(row.key, attempt), stage: row.stage, stageAt: row.stageAt, stageCause, version: jobVersion },
        wake: { version: wake?.version ?? 0 },
        attempt: { n: attempt, version: attemptVersion, sandbox, released, turns: views },
        live,
        question: row.stage === "waiting" ? questionOf(row.question) : null,
        intents: { prRetries, answers, controls: all.filter((c) => c.kind !== "stop"), stop: all.find((c) => c.kind === "stop") ?? null },
        capacity: { ahead: await jobsAhead(tx, job), max: maxRunning },
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

type Steering = Pick<TurnView, "controls" | "lastSteerPromptSeq">;

async function steeringOf(tx: Queryable, ids: readonly TurnId[]): Promise<Map<TurnId, Steering>> {
  const steering = new Map<TurnId, Steering>();
  if (ids.length === 0) return steering;
  const rows = await tx
    .select({ stream: events.stream, type: events.type, seq: events.streamVersion, controlId: sql<string | null>`${events.payload}->>'control_id'`, source: sql<string | null>`${events.payload}->>'source'` })
    .from(events)
    .where(and(inArray(events.stream, ids.map(turnStream)), inArray(events.type, [controlReceived.type, promptSent.type])))
    .orderBy(asc(events.seq));
  for (const row of rows) {
    const turn = row.stream.slice("turn:".length) as TurnId;
    const view = steering.get(turn) ?? { controls: [], lastSteerPromptSeq: null };
    if (row.type === controlReceived.type && row.controlId) steering.set(turn, { ...view, controls: [...view.controls, { id: row.controlId, receivedSeq: row.seq }] });
    else if (row.source === "steer") steering.set(turn, { ...view, lastSteerPromptSeq: row.seq });
  }
  return steering;
}

function jobFactEvent(p: JobProgress, fact: Exclude<JobFact, { kind: "job_settled" }>): NewEvent {
  const job = p.job.id;
  switch (fact.kind) {
    case "sandbox_released":
      return { type: sandboxReleased, source: "workflows", payload: { attempt: p.attempt.n, sandbox_id: fact.sandboxId }, idempotencyKey: `sandbox-released:${job}#${p.attempt.n}` };
    case "control_delivered":
      return { type: controlDelivered, source: "workflows", payload: { control_id: fact.control, turn_id: fact.turn }, idempotencyKey: `control-delivered:${job}:${fact.control}:${fact.turn}` };
    case "control_settled":
      return { type: controlSettled, source: "workflows", payload: { control_id: fact.control, result: fact.result }, idempotencyKey: `control-settled:${job}:${fact.control}` };
  }
}

/** The only writer of reactor facts. Fenced on the job stream head the reactor decided from: "conflict" means reload. */
export async function recordJobFact(db: Db, p: JobProgress, fact: JobFact): Promise<"recorded" | "already" | "conflict"> {
  const stream = jobStream(p.job.id);
  try {
    return await db.transaction(async (tx) => {
      if (fact.kind === "job_settled") {
        const { rows } = await tx.execute<{ now: Date | string }>(sql`select now() as now from jobs where id = ${p.job.id} for update`);
        if ((await streamHead(tx, stream)) !== p.job.version) return "conflict";
        const move = { stage: "failed", at: new Date(rows[0]!.now), eventId: settleMoveId(fact.cause, p.job.id, p.attempt.n), branch: p.job.branch } as const;
        if ((await moveStage(tx, p.job.id, move)).outcome === "skip") return "already";
      } else {
        const [row] = await insertEvents(tx, stream, [jobFactEvent(p, fact)], { expectedVersion: p.job.version });
        if (!row?.inserted) return "already";
      }
      await wakeJob(tx, p.job.id);
      return "recorded";
    });
  } catch (error) {
    if (error instanceof VersionConflict && error.stream === stream) return "conflict";
    throw error;
  }
}

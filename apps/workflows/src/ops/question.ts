import { ANSWER_TEXT_MAX, AttemptNumber, type ControlState, ControlRequest, controlOf, JobId, type JobProgress, QuestionId, steerApplied, type TaskStarter, TurnId, type TurnView } from "@factory/core";
import { controlReceived, driverFinished, promptSent, sessionReady } from "@factory/events";
import { attemptStream, controlIntent, type Db, loadJobProgress, ownerPrincipal, prStateOf, questionOf, readStream, schema, slotQueue, submitIntent, turnHome } from "@factory/db";
import { and, asc, eq, inArray } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { z } from "zod";

const PROMPT_EXCERPT = 280;

const byJob = z.strictObject({ job: JobId });
const byTurn = z.strictObject({ turn: TurnId });
type JobRef = z.infer<typeof byJob> | z.infer<typeof byTurn>;

export const JobStateInput = z.union([byJob, byTurn]);

const answer = z.strictObject({
  questionId: QuestionId,
  option: z.number().int().min(0).max(2).nullable().default(null),
  text: z.string().max(ANSWER_TEXT_MAX).trim().default(""),
  requestId: z.uuid().default(() => randomUUID()),
});

export const AnswerInput = z
  .union([answer.extend(byJob.shape), answer.extend(byTurn.shape)])
  .refine((a) => a.option !== null || a.text !== "", { message: "Pick an option or write an answer." });

const jobOf = async (db: Db, ref: JobRef) => ("job" in ref ? ref.job : (await turnHome(db, ref.turn)).job);

type Line = { stream: string; type: string; seq: number; payload: unknown; at: Date };

/** When each control reached the driver and was applied, read from the turn streams, so a lane can time click to applied. */
function controlTimes(control: ControlState, turns: readonly TurnView[], lines: readonly Line[], requestedTurns: ReadonlyMap<string, Date>) {
  const received = lines.find((l) => l.type === controlReceived.type && controlReceived.payload.parse(l.payload).control_id === control.id);
  const own = turns.find((t) => controlOf(t.cause) === control.id);
  let appliedAt: Date | null = null;
  if (control.kind === "steer") {
    const prompt = received && lines.find((l) => l.type === promptSent.type && l.stream === received.stream && l.seq > received.seq && promptSent.payload.parse(l.payload).source === "steer");
    appliedAt = own ? (requestedTurns.get(own.id) ?? null) : (prompt?.at ?? null);
  } else {
    appliedAt = lines.find((l) => l.type === driverFinished.type && driverFinished.payload.parse(l.payload).stopped_by === control.id)?.at ?? null;
  }
  return {
    id: control.id,
    kind: control.kind,
    reason: control.reason,
    text: control.text?.slice(0, PROMPT_EXCERPT) ?? null,
    recordedAt: control.requestedAt.toISOString(),
    delivered: control.delivered ? { turn: control.delivered.turn, at: control.delivered.at.toISOString() } : null,
    received: received ? { turn: received.stream.slice("turn:".length), seq: received.seq, at: received.at.toISOString() } : null,
    applied: appliedAt ? { at: appliedAt.toISOString(), as: control.kind !== "steer" ? "driver_finished" : own ? "turn" : "steer_prompt", turn: own?.id ?? null } : null,
    steerApplied: control.kind === "steer" ? steerApplied(control, turns) : null,
    settled: control.settled,
  };
}

async function slotsOf(db: Db, progress: JobProgress, max: number) {
  const queue = await slotQueue(db, max);
  const repo = progress.job.repo;
  return { running: queue.live.length, max, repoRunning: queue.live.filter((l) => l.repo === repo).length, repoCap: queue.caps.get(repo) ?? null, forThisJob: progress.capacity };
}

export async function jobState(db: Db, input: z.infer<typeof JobStateInput>, maxRunning: number) {
  const job = await jobOf(db, input);
  const progress = await loadJobProgress(db, job, maxRunning);
  const facts = await db.transaction(
    async (tx) => {
      const [row] = await tx.select().from(schema.jobs).where(eq(schema.jobs.id, job));
      if (!row) throw new Error(`job ${job} was never claimed`);
      const turnRows = await tx.select().from(schema.turns).where(eq(schema.turns.job, job)).orderBy(asc(schema.turns.attempt), asc(schema.turns.n));
      const sessions = await tx
        .select({ stream: schema.events.stream, payload: schema.events.payload })
        .from(schema.events)
        .where(and(eq(schema.events.job, job), eq(schema.events.type, sessionReady.type)))
        .orderBy(asc(schema.events.seq));
      const resumed = new Map(sessions.map((s) => [s.stream.replace(/^turn:/, ""), sessionReady.payload.parse(s.payload).resumed]));
      const attempt = AttemptNumber.parse(row.attempt);
      const latest = turnRows.filter((t) => t.attempt === attempt).at(-1);
      const facts = latest ? await readStream(tx, attemptStream(job, attempt), 0, 10_000) : [];
      return {
        job,
        stage: row.stage,
        attempt,
        question: row.stage === "waiting" ? questionOf(row.question) : null,
        pr: { turn: latest?.id ?? null, state: latest ? prStateOf(facts, latest.id) : "none", number: row.prNumber, url: row.prUrl, head: row.prHead },
        turns: turnRows.map((t) => ({
          id: t.id,
          attempt: t.attempt,
          n: t.n,
          kind: t.kind,
          state: t.state,
          outcome: t.outcome,
          sandboxId: t.sandboxId,
          sessionId: t.sessionId,
          resumed: resumed.get(t.id) ?? null,
          runId: t.runId,
          generation: t.generation,
          requestedAt: t.requestedAt.toISOString(),
          endedAt: t.endedAt?.toISOString() ?? null,
          prompt: t.prompt.slice(0, PROMPT_EXCERPT),
        })),
        stopRequestedAt: row.stopRequestedAt?.toISOString() ?? null,
        requestedTurns: new Map(turnRows.map((t) => [t.id as string, t.requestedAt])),
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
  const lines: Line[] = await db
    .select({ stream: schema.events.stream, type: schema.events.type, seq: schema.events.streamVersion, payload: schema.events.payload, at: schema.events.createdAt })
    .from(schema.events)
    .where(and(eq(schema.events.job, job), inArray(schema.events.type, [controlReceived.type, promptSent.type, driverFinished.type])))
    .orderBy(asc(schema.events.seq));
  const { requestedTurns, ...state } = facts;
  const all = [...progress.intents.controls, ...(progress.intents.stop ? [progress.intents.stop] : [])];
  return {
    ...state,
    controls: all.map((c) => controlTimes(c, progress.attempt.turns, lines, requestedTurns)),
    slots: await slotsOf(db, progress, maxRunning),
  };
}

export const ControlOpsInput = z
  .strictObject({
    job: JobId.optional(),
    turn: TurnId.optional(),
    action: z.enum(["message", "interrupt", "stop"]),
    text: z.string().optional(),
    requestId: z.uuid().default(() => randomUUID()),
  })
  .refine((c) => (c.job === undefined) !== (c.turn === undefined), { message: "Name a job or a turn, not both." });

export async function opsPrincipal(db: Db) {
  const owner = await ownerPrincipal(db);
  if (!owner) throw new Error("The owner has not signed in yet, so an ops task has no principal to act as.");
  return owner;
}

export async function smokeControl(db: Db, tasks: TaskStarter, input: z.infer<typeof ControlOpsInput>) {
  const job = await jobOf(db, input.job ? { job: input.job } : { turn: input.turn as TurnId });
  const request = ControlRequest.parse({ action: input.action, requestId: input.requestId, ...(input.action === "message" ? { text: input.text ?? "" } : {}) });
  const result = await submitIntent(db, async () => tasks, await opsPrincipal(db), job, controlIntent(request));
  return { job, action: input.action, requestId: input.requestId, ...result };
}

export async function smokeAnswer(db: Db, tasks: TaskStarter, input: z.infer<typeof AnswerInput>) {
  const job = await jobOf(db, input);
  const { questionId, option, text, requestId } = input;
  const result = await submitIntent(db, async () => tasks, await opsPrincipal(db), job, { kind: "answer", questionId, option, text, requestId });
  return { job, questionId, requestId, ...result };
}

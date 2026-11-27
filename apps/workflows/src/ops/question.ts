import { ANSWER_TEXT_MAX, AttemptNumber, JobId, QuestionId, type TaskStarter, TurnId } from "@factory/core";
import { sessionReady } from "@factory/events";
import { attemptStream, type Db, prStateOf, questionOf, readStream, schema, submitIntent, turnHome } from "@factory/db";
import { and, asc, eq } from "drizzle-orm";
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

export async function jobState(db: Db, input: z.infer<typeof JobStateInput>) {
  const job = await jobOf(db, input);
  return db.transaction(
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
          prompt: t.prompt.slice(0, PROMPT_EXCERPT),
        })),
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

export async function smokeAnswer(db: Db, tasks: TaskStarter, input: z.infer<typeof AnswerInput>) {
  const job = await jobOf(db, input);
  const { questionId, option, text, requestId } = input;
  const result = await submitIntent(db, async () => tasks, job, { kind: "answer", questionId, option, text, by: "ops", requestId });
  return { job, questionId, requestId, ...result };
}

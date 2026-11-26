import { attemptBranch, composeTurnPrompt, type TaskStarter, TurnId } from "@factory/core";
import { type Db, dispatchTurn, loadTurnProgress, requestTurn, schema } from "@factory/db";
import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { z } from "zod";

export const FollowUpInput = z.strictObject({
  turn: TurnId,
  prompt: z.string().min(1).max(4_000),
  breakResume: z.boolean().optional(),
});

const MAX_CONFLICTS = 3;

/** Requests the turn after `turn` on its attempt and dispatches it. With breakResume, the turn resumes a session the agent cannot load. */
export async function smokeFollowUp(db: Db, tasks: TaskStarter, input: z.infer<typeof FollowUpInput>) {
  for (let tries = 1; ; tries++) {
    const p = await loadTurnProgress(db, input.turn);
    const [job] = await db.select({ task: schema.jobs.task, title: schema.jobs.title }).from(schema.jobs).where(eq(schema.jobs.id, p.job.id));
    if (!job) throw new Error(`job ${p.job.id} has no row`);
    const prompt = composeTurnPrompt({ kind: "steer", message: input.prompt, job: { task: job.task ?? job.title, branch: attemptBranch(p.job.key, p.attempt) } });
    const result = await db.transaction((tx) =>
      requestTurn(
        tx,
        { job: p.job, attempt: { n: p.attempt, version: p.attemptVersion } },
        { kind: "steer", cause: { kind: "follow_up", after: input.turn }, prompt, model: p.turn.model, resume: input.breakResume ? { sessionId: randomUUID() } : "previous" },
      ),
    );
    if (result.kind === "conflict" && tries < MAX_CONFLICTS) continue;
    if (result.kind !== "requested") return { after: input.turn, ...result };
    const { runId } = await dispatchTurn(db, tasks, result.turn, { ops: { keepSandbox: true } });
    return { after: input.turn, ...result, runId };
  }
}

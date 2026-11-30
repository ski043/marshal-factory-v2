import { attemptBranch, composeTurnPrompt, type TaskStarter, TurnId } from "@factory/core";
import { type Db, dispatchTurn, kickJob, loadTurnProgress, requestTurn, schema } from "@factory/db";
import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { z } from "zod";

export const FollowUpInput = z.strictObject({
  turn: TurnId,
  prompt: z.string().min(1).max(4_000),
  breakResume: z.boolean().optional(),
  dispatchBy: z.enum(["ops", "reactor"]).optional(),
});

const MAX_CONFLICTS = 3;

export async function smokeFollowUp(db: Db, tasks: TaskStarter, input: z.infer<typeof FollowUpInput>, maxRunning: number) {
  for (let tries = 1; ; tries++) {
    const p = await loadTurnProgress(db, input.turn);
    const [job] = await db.select({ task: schema.jobs.task, title: schema.jobs.title }).from(schema.jobs).where(eq(schema.jobs.id, p.job.id));
    if (!job) throw new Error(`job ${p.job.id} has no row`);
    const prompt = composeTurnPrompt({ kind: "steer", message: input.prompt, job: { task: job.task ?? job.title, branch: attemptBranch(p.job.key, p.attempt), attempt: { n: p.attempt, branch: attemptBranch(p.job.key, p.attempt), retry: null } } });
    const result = await db.transaction((tx) =>
      requestTurn(
        tx,
        { job: p.job, attempt: { n: p.attempt, version: p.attemptVersion } },
        { kind: "steer", cause: { kind: "follow_up", after: input.turn }, prompt, model: p.turn.model, resume: input.breakResume ? { sessionId: randomUUID() } : "previous" },
        maxRunning,
      ),
    );
    if (result.kind === "conflict" && tries < MAX_CONFLICTS) continue;
    if (result.kind !== "requested" && !(result.kind === "already" && (await loadTurnProgress(db, result.turn)).turn.life.phase === "pending")) return { after: input.turn, ...result };
    if (input.dispatchBy === "reactor") return { after: input.turn, ...result, kicked: await kickJob(tasks, p.job.id, { cause: "intent", id: `follow-up:${result.turn}` }) };
    const { runId } = await dispatchTurn(db, tasks, result.turn);
    return { after: input.turn, ...result, runId };
  }
}

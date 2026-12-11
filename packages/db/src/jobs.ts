import { AttemptNumber, CommandId, HARNESS_IDS, type JobId, jobId, RepoFullName, Source, TurnId } from "@factory/core";
import { clip, jobClaimed, MODEL_MAX, TASK_MAX, TITLE_MAX } from "@factory/events";
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { openAttempt } from "./attempts";
import type { Db, Tx } from "./pool";
import { requestTurn } from "./requests";
import { isPruned, JobPruned } from "./retention";
import { jobs } from "./schema";
import { append } from "./store";
import { jobStream } from "./streams";
import { wakeJob } from "./wakes";

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

function digest32(input: string, n: number): string {
  const bytes = createHash("sha256").update(input).digest();
  let out = "";
  for (let bit = 0; out.length < n; bit += 5) {
    const byte = bit >> 3;
    const word = ((bytes[byte] ?? 0) << 8) | (bytes[byte + 1] ?? 0);
    out += BASE32[(word >> (11 - (bit & 7))) & 31];
  }
  return out;
}

export const jobKeyOf = (job: JobId) => `d-${digest32(job, 8)}`;
export const turnIdOf = (job: JobId, attempt: AttemptNumber, n: number) => TurnId.parse(`turn_${digest32(`${job}#${attempt}#${n}`, 24)}`);
export const sandboxNameOf = (job: JobId, attempt: AttemptNumber) => `fx-${digest32(`${job}#${attempt}`, 24)}`;
export const checksSandboxNameOf = (job: JobId, attempt: AttemptNumber, sha: string) => `chk-${digest32(`${job}#${attempt}:${sha}`, 24)}`;
export const commandIdOf = (job: JobId, attempt: AttemptNumber, requestId: string) => CommandId.parse(`cmd_${digest32(`${job}#${attempt}:${requestId}`, 24)}`);

export const JobDraft = z.strictObject({
  source: Source,
  externalId: z.string().min(1),
  task: z.string().max(TASK_MAX).refine((task) => task.trim() !== "", "a task needs text"),
  repo: RepoFullName,
  claimedBy: z.string().min(1),
  harness: z.enum(HARNESS_IDS).default("claude"),
  model: z.string().min(1).max(MODEL_MAX).nullish(),
});
export type JobDraft = z.input<typeof JobDraft>;

export interface Claimed {
  job: JobId;
  attempt: AttemptNumber;
  turn: TurnId | null;
}

export class ClaimSuperseded extends Error {
  constructor(readonly job: JobId) {
    super(`the claim of ${job} no longer holds`);
  }
}

/** `holds` runs first in the claim's transaction and may lock the rows it reads; when it returns false nothing is claimed and `ClaimSuperseded` is thrown. */
export async function claimJob(db: Db, input: JobDraft, max: number, holds?: (tx: Tx) => Promise<boolean>): Promise<Claimed> {
  const draft = JobDraft.parse(input);
  const job = jobId(draft.source, draft.externalId);
  const attempt = AttemptNumber.parse(1);
  const title = clip(draft.task.trim().split("\n")[0] || draft.task.trim(), TITLE_MAX);
  const turn = await db.transaction(async (tx) => {
    if (holds && !(await holds(tx))) throw new ClaimSuperseded(job);
    const [existing] = await tx.select({ id: jobs.id }).from(jobs).where(eq(jobs.id, job)).for("update");
    if (!existing && (await isPruned(tx, job))) throw new JobPruned(job);
    await append(tx, jobStream(job), [{ type: jobClaimed, source: draft.claimedBy, payload: { key: jobKeyOf(job), title, repo: draft.repo, task: draft.task, harness: draft.harness, model: draft.model ?? null }, idempotencyKey: `job-claimed:${job}` }]);
    const opened = await openAttempt(tx, job, attempt, null, draft.claimedBy);
    const at = { job: { id: job }, attempt: { n: attempt, version: opened === "already" ? 1 : opened.version } };
    const result = await requestTurn(tx, at, { kind: "start", cause: { kind: "start" }, prompt: draft.task, model: null, resume: "previous" }, max);
    switch (result.kind) {
      case "requested":
      case "already":
      case "busy":
        return "turn" in result ? result.turn : null;
      case "no_slot":
        await wakeJob(tx, job);
        return null;
      case "conflict":
        throw new Error(`job ${job} changed while it was claimed`);
    }
  });
  return { job, attempt, turn };
}

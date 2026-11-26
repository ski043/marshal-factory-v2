import { AttemptNumber, type JobId, jobId, RepoFullName, Source, TurnId } from "@factory/core";
import { attemptStarted, clip, jobClaimed, MODEL_MAX, TASK_MAX, TITLE_MAX } from "@factory/events";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { Db } from "./pool";
import { requestTurn } from "./requests";
import { append } from "./store";
import { attemptStream, jobStream } from "./streams";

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

export const JobDraft = z.strictObject({
  source: Source,
  externalId: z.string().min(1),
  task: z.string().max(TASK_MAX).refine((task) => task.trim() !== "", "a task needs text"),
  repo: RepoFullName,
  claimedBy: z.string().min(1),
  model: z.string().min(1).max(MODEL_MAX).nullish(),
});
export type JobDraft = z.input<typeof JobDraft>;

export interface Claimed {
  job: JobId;
  attempt: AttemptNumber;
  /** Null when every slot was taken: the job stays queued until the reactor requests turn 1. */
  turn: TurnId | null;
}

/** Claims the job and requests turn 1 in one transaction, under requestTurn's capacity lock. A repeated claim returns the first. */
export async function claimJob(db: Db, input: JobDraft, max: number): Promise<Claimed> {
  const draft = JobDraft.parse(input);
  const job = jobId(draft.source, draft.externalId);
  const attempt = AttemptNumber.parse(1);
  const title = clip(draft.task.trim().split("\n")[0] || draft.task.trim(), TITLE_MAX);
  const turn = await db.transaction(async (tx) => {
    await append(tx, jobStream(job), [{ type: jobClaimed, source: draft.claimedBy, payload: { key: jobKeyOf(job), title, repo: draft.repo, task: draft.task }, idempotencyKey: `job-claimed:${job}` }]);
    const [started] = await append(tx, attemptStream(job, attempt), [{ type: attemptStarted, source: draft.claimedBy, payload: {}, idempotencyKey: `attempt-started:${job}#${attempt}` }]);
    const at = { job: { id: job }, attempt: { n: attempt, version: started?.streamVersion ?? 0 } };
    const result = await requestTurn(tx, at, { kind: "start", cause: { kind: "start" }, prompt: draft.task, model: draft.model ?? null, resume: "previous" }, max);
    switch (result.kind) {
      case "requested":
      case "already":
      case "busy":
        return result.turn;
      case "no_slot":
        return null;
      case "conflict":
        throw new Error(`job ${job} changed while it was claimed`);
    }
  });
  return { job, attempt, turn };
}

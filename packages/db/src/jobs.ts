import { AttemptNumber, type JobId, jobId, type RepoFullName, type Source, TurnId, type TurnKind } from "@factory/core";
import { attemptStarted, clip, jobClaimed, TITLE_MAX, turnRequested } from "@factory/events";
import { createHash } from "node:crypto";
import type { Db } from "./pool";
import { append } from "./store";
import { attemptStream, jobStream } from "./streams";

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

/** `n` lowercase base32 characters of sha256(input): stable names that fit Render's 64 and the turn id's 200. */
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

export interface JobDraft {
  source: Source;
  externalId: string;
  task: string;
  repo: RepoFullName;
  /** Who claimed it, such as the owner's GitHub login. */
  by: string;
  model?: string | null;
  kind?: TurnKind;
}

export interface Claimed {
  job: JobId;
  attempt: AttemptNumber;
  turn: TurnId;
}

/** Claims the job with its first attempt and turn. Every id derives from the draft, so a repeat claims nothing new and returns the same ids. */
export async function claimJob(db: Db, draft: JobDraft): Promise<Claimed> {
  const job = jobId(draft.source, draft.externalId);
  const attempt = AttemptNumber.parse(1);
  const turn = turnIdOf(job, attempt, 1);
  const title = clip(draft.task.trim().split("\n")[0] || draft.task.trim(), TITLE_MAX);
  await db.transaction(async (tx) => {
    await append(tx, jobStream(job), [{ type: jobClaimed, source: draft.by, payload: { key: jobKeyOf(job), title, repo: draft.repo }, idempotencyKey: `job-claimed:${job}` }]);
    await append(tx, attemptStream(job, attempt), [
      { type: attemptStarted, source: draft.by, payload: {}, idempotencyKey: `attempt-started:${job}#${attempt}` },
      {
        type: turnRequested,
        source: draft.by,
        payload: { turn_id: turn, n: 1, kind: draft.kind ?? "start", prompt: draft.task, model: draft.model ?? null },
        idempotencyKey: `turn-requested:${turn}`,
      },
    ]);
  });
  return { job, attempt, turn };
}

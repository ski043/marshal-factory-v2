import { AttemptNumber, factoryEventId, jobId, mergeIdOf, RepoFullName } from "@factory/core";
import { attemptStream, type Db, insertEvents, jobKeyOf, jobStream, moveStage } from "@factory/db";
import { attemptStarted, jobClaimed, mergeRecorded, watchEnded } from "@factory/events";
import { randomUUID } from "node:crypto";
import { z } from "zod";

export const SmokeInboxInput = z.strictObject({ repo: RepoFullName, number: z.number().int().positive().default(999_999) });

export const FIXTURE_DETAIL = "Fixture from smokeInbox: no merge happened and main is not red. Do not press Retry revert.";

/**
 * Dev only. A failed revert cannot be produced on demand, so this writes a merged job whose watch ended revert_failed, in one
 * transaction: the reactor never sees it half written. It has no turn and no sandbox, so the reactor has nothing to do for it.
 * `number` names no real PR, so a Retry revert pressed by mistake fails at GitHub.
 */
export async function smokeInbox(db: Db, input: z.output<typeof SmokeInboxInput>) {
  const job = jobId("dashboard", randomUUID());
  const source = "smokeInbox";
  const attempt = AttemptNumber.parse(1);
  await db.transaction(async (tx) => {
    await insertEvents(tx, jobStream(job), [{ type: jobClaimed, source, payload: { key: jobKeyOf(job), title: "[fixture] A failed revert for the inbox check", repo: input.repo } }], { expectedVersion: 0 });
    await insertEvents(tx, attemptStream(job, attempt), [{ type: attemptStarted, source, payload: {} }], { expectedVersion: 0 });
    const move = await moveStage(tx, job, { stage: "merged", at: new Date(), eventId: factoryEventId("merged", `${job}#1`) }, source);
    if (move.outcome !== "apply") throw new Error(`the fixture cannot move to merged: ${move.reason}`);
    await insertEvents(tx, jobStream(job), [
      { type: mergeRecorded, source, payload: { attempt, number: input.number, sha: null, via: "factory", by: null, trigger: "auto" }, idempotencyKey: `merge-recorded:${job}#1` },
      { type: watchEnded, source, payload: { merge_id: mergeIdOf(job, attempt), state: "revert_failed", retry: false, compared_sha: null, detail: FIXTURE_DETAIL, revert_number: null }, idempotencyKey: `watch-ended:${mergeIdOf(job, attempt)}` },
    ]);
  });
  return { job };
}

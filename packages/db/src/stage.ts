import { decideStage, type JobId, type StageMove, type StageVerdict } from "@factory/core";
import { clip, jobStageChanged, jobStageRefused, TITLE_MAX } from "@factory/events";
import { eq } from "drizzle-orm";
import type { Tx } from "./pool";
import { streamHead } from "./read";
import { jobs } from "./schema";
import { insertEvents } from "./store";
import { jobStream } from "./streams";

/**
 * The only caller of decideStage. The job row is locked for the decision, so two moves on one job
 * decide one after the other. An applied move appends job.stage_changed and a refused one
 * job.stage_refused, each keyed by the move id; a skip appends nothing.
 */
export async function moveStage(tx: Tx, job: JobId, move: StageMove, source = "factory"): Promise<StageVerdict> {
  const [row] = await tx.select().from(jobs).where(eq(jobs.id, job)).for("update");
  if (!row) throw new Error(`job ${job} was never claimed`);
  const verdict = decideStage(row, move);
  if (verdict.outcome === "skip") return verdict;
  const stream = jobStream(job);
  const common = { from: row.stage, to: move.stage, cause: verdict.cause, move_id: move.eventId };
  const event =
    verdict.outcome === "apply"
      ? { type: jobStageChanged, source, payload: { ...common, at: move.at.toISOString() }, idempotencyKey: `stage:${job}:${move.eventId}` }
      : { type: jobStageRefused, source, payload: { ...common, reason: clip(verdict.reason, TITLE_MAX) }, idempotencyKey: `stage-refused:${job}:${move.eventId}` };
  await insertEvents(tx, stream, [event], { expectedVersion: await streamHead(tx, stream) });
  return verdict;
}

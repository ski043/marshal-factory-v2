// Adapted from render-examples/software-factory (MIT, © 2026 Render Services, Inc.), app/events/catalog.ts@21ce196
import { Cause, JobId, RepoFullName, Stage } from "@factory/core";
import { z } from "zod";

export interface EventSpec<S extends z.ZodType = z.ZodType> {
  readonly type: string;
  readonly version: number;
  readonly payload: S;
}

export function defineEvent<S extends z.ZodType>(type: string, version: number, payload: S): EventSpec<S> {
  return { type, version, payload };
}

const name = z.string().min(1).max(100);
const id = z.string().min(1).max(200);

/** A job enters the factory, at queued. Its stream is `job:<id>`. */
export const jobClaimed = defineEvent(
  "job.claimed",
  1,
  z.strictObject({ key: z.string().min(1).max(64), title: z.string().min(1).max(500), repo: RepoFullName }),
);

/** A stage move decideStage applied. `move_id` is the move's own id, which decideStage dedupes on. */
export const jobStageChanged = defineEvent(
  "job.stage_changed",
  1,
  z.strictObject({ from: Stage, to: Stage, cause: Cause, move_id: id, at: z.iso.datetime({ offset: true }) }),
);

/** An attempt at a job starts. Its stream, `attempt:<job>#<n>`, names the attempt. */
export const attemptStarted = defineEvent("attempt.started", 1, z.strictObject({}));

/** A webhook delivery or source event the factory received, and what it decided. */
export const deliveryRecorded = defineEvent(
  "delivery.recorded",
  1,
  z.strictObject({ event: name, verdict: z.string().min(1).max(200), job: JobId.optional() }),
);

export const EVENTS = [jobClaimed, jobStageChanged, attemptStarted, deliveryRecorded] as const;

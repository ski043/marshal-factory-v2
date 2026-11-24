// Adapted from render-examples/software-factory (MIT, © 2026 Render Services, Inc.), app/events/catalog.ts@21ce196
import { Cause, JobId, RepoFullName, Stage } from "@factory/core";
import { z } from "zod";
import { defineEvent } from "./define";
import { ID_MAX } from "./limits";

const name = z.string().min(1).max(100);
const id = z.string().min(1).max(ID_MAX);

/** A job enters the factory, at queued. Its stream is `job:<id>`. */
export const jobClaimed = defineEvent(
  "job",
  "job.claimed",
  1,
  z.strictObject({ key: z.string().min(1).max(64), title: z.string().min(1).max(500), repo: RepoFullName }),
);

/** A stage move decideStage applied. `move_id` is the move's own id, which decideStage dedupes on. */
export const jobStageChanged = defineEvent(
  "job",
  "job.stage_changed",
  1,
  z.strictObject({ from: Stage, to: Stage, cause: Cause, move_id: id, at: z.iso.datetime({ offset: true }) }),
);

/** An attempt at a job starts. Its stream, `attempt:<job>#<n>`, names the attempt. */
export const attemptStarted = defineEvent("attempt", "attempt.started", 1, z.strictObject({}));

/** A webhook delivery or source event the factory received, and what it decided. */
export const deliveryRecorded = defineEvent(
  "delivery",
  "delivery.recorded",
  1,
  z.strictObject({ event: name, verdict: z.string().min(1).max(200), job: JobId.optional() }),
);

import { z } from "zod";
import { AttemptNumber } from "./ids";
import { TurnOutcome } from "./turns";

export const NOTE_MAX = 4_000;
/** Operator decision 12: a guard against a runaway, not a budget. */
export const MAX_ATTEMPTS = 5;

/**
 * Everything attempt n + 1 needs to know about attempt n, written once into attempt.started, so no reader scans an old stream.
 * Enums, numbers and the person's note only. Nothing in it came from the agent or from GitHub text.
 */
export const RetryRecord = z.strictObject({
  of: AttemptNumber,
  by: z.string().min(1).max(100),
  request_id: z.uuid(),
  note: z.string().max(NOTE_MAX).nullable(),
  failure: z.strictObject({ cause: z.enum(["turn_failed", "stop", "closed"]), outcome: TurnOutcome.nullable(), at: z.iso.datetime() }),
  pr: z.strictObject({ number: z.number().int().positive(), url: z.string().max(300), closedBy: z.enum(["factory", "human"]) }).nullable(),
  spendUsd: z.number().nonnegative(),
  /** failure.at + keptSandboxMs. The sweeper's only input about an earlier attempt. */
  keepSandboxUntil: z.iso.datetime(),
});
export type RetryRecord = z.infer<typeof RetryRecord>;

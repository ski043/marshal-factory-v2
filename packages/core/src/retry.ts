import { z } from "zod";
import { AttemptNumber } from "./ids";
import { TurnOutcome } from "./turns";

export const NOTE_MAX = 4_000;
export const MAX_ATTEMPTS = 5;

export const RetryRecord = z.strictObject({
  of: AttemptNumber,
  by: z.string().min(1).max(100),
  request_id: z.uuid(),
  note: z.string().max(NOTE_MAX).nullable(),
  failure: z.strictObject({ cause: z.enum(["turn_failed", "stop", "closed"]), outcome: TurnOutcome.nullable(), at: z.iso.datetime() }),
  pr: z.strictObject({ number: z.number().int().positive(), url: z.string().max(300), closedBy: z.enum(["factory", "human"]) }).nullable(),
  spendUsd: z.number().nonnegative(),
  keepSandboxUntil: z.iso.datetime(),
});
export type RetryRecord = z.infer<typeof RetryRecord>;

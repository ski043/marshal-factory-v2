import { AttemptNumber, JobId, TurnId } from "@factory/core";
import { z } from "zod";

export const OpenPrInput = z.strictObject({ job: JobId, attempt: AttemptNumber, turn_id: TurnId, request_seq: z.number().int().positive().nullable() });
export type OpenPrInput = z.infer<typeof OpenPrInput>;

export function openPr(input: OpenPrInput) {
  return { skipped: "step 7", turn: input.turn_id };
}

import { ActorId, boardCard, JobId, jobActions, MESSAGE_TEXT_MAX, type TaskStarter } from "@factory/core";
import { type Db, loadBoardRow, submitIntent } from "@factory/db";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { opsPrincipal } from "./question";

const requestId = z.uuid().default(() => randomUUID());
export const SmokeTakeoverInput = z.discriminatedUnion("action", [
  z.strictObject({ job: JobId, action: z.literal("take_over"), displaces: ActorId.nullable().default(null), requestId }),
  z.strictObject({ job: JobId, action: z.literal("hand_back"), note: z.string().max(MESSAGE_TEXT_MAX).nullable().default(null), requestId }),
]);

export async function smokeTakeover(db: Db, tasks: TaskStarter, input: z.output<typeof SmokeTakeoverInput>) {
  const me = await opsPrincipal(db);
  const intent = input.action === "take_over" ? { kind: "take_over" as const, displaces: input.displaces, requestId: input.requestId } : { kind: "hand_back" as const, note: input.note, requestId: input.requestId };
  const result = await submitIntent(db, async () => tasks, me, input.job, intent);
  const row = await loadBoardRow(db, input.job);
  return { job: input.job, action: input.action, requestId: input.requestId, ...result, driver: row?.driver ?? null, actions: row && jobActions(boardCard(row).acts, me) };
}

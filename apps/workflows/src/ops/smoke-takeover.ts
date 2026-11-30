import { boardCard, JobId, jobActions, MESSAGE_TEXT_MAX, type TaskStarter } from "@factory/core";
import { type Db, loadBoardRow, submitIntent } from "@factory/db";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { opsPrincipal } from "./question";

const requestId = z.uuid().default(() => randomUUID());
export const SmokeTakeoverInput = z.discriminatedUnion("action", [
  z.strictObject({ job: JobId, action: z.literal("take_over"), force: z.boolean().default(false), requestId }),
  z.strictObject({ job: JobId, action: z.literal("hand_back"), note: z.string().max(MESSAGE_TEXT_MAX).nullable().default(null), requestId }),
]);

/** Takes over or hands back as the bound owner through the page's submitIntent, then prints what the page would offer. */
export async function smokeTakeover(db: Db, tasks: TaskStarter, input: z.output<typeof SmokeTakeoverInput>) {
  const me = await opsPrincipal(db);
  const intent = input.action === "take_over" ? { kind: "take_over" as const, force: input.force, requestId: input.requestId } : { kind: "hand_back" as const, note: input.note, requestId: input.requestId };
  const result = await submitIntent(db, async () => tasks, me, input.job, intent);
  const row = await loadBoardRow(db, input.job);
  return { job: input.job, action: input.action, requestId: input.requestId, ...result, driver: row?.driver ?? null, actions: row && jobActions(boardCard(row).acts, me) };
}

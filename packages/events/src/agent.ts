import { HARNESS_IDS, REPORTED_STAGES, reportedTokens, StopReason, type TurnTokens } from "@factory/core";
import { z } from "zod";
import { defineEvent } from "./define";
import { ID_MAX, MESSAGE_PART_MAX, PATH_MAX, PREVIEW_MAX, SUMMARY_MAX, TEXT_MAX, TITLE_MAX } from "./limits";

const id = z.string().min(1).max(ID_MAX);
const count = z.number().int().nonnegative();

export const StageReport = z.discriminatedUnion("stage", [
  z.strictObject({
    stage: z.literal("waiting"),
    summary: z.string().max(SUMMARY_MAX),
    question: z.strictObject({ text: z.string().min(1).max(SUMMARY_MAX), options: z.array(z.string().min(1).max(TITLE_MAX)).min(2).max(3) }),
  }),
  ...REPORTED_STAGES.filter((stage) => stage !== "waiting").map((stage) => z.strictObject({ stage: z.literal(stage), summary: z.string().max(SUMMARY_MAX) })),
]);
export type StageReport = z.infer<typeof StageReport>;

export const PrAssessment = z.strictObject({
  recommendation: z.enum(["merge", "handover"]),
  interpretation: z.string().min(1).max(2000),
  assumptions: z.array(z.string().min(1).max(500)).max(12),
  confidence: z.strictObject({ confident: z.boolean(), reason: z.string().min(1).max(1000).optional() }),
  notes: z.string().min(1).max(2000).optional(),
});
export type PrAssessment = z.infer<typeof PrAssessment>;

export const PrRequest = z.strictObject({ title: z.string().min(1).max(200), body: z.string().max(TEXT_MAX), assessment: PrAssessment.optional() });
export type PrRequest = z.infer<typeof PrRequest>;

export const sessionReady = defineEvent(
  "turn",
  "session.ready",
  1,
  z.strictObject({ harness: z.enum(HARNESS_IDS), harness_version: id, session_id: id, resumed: z.boolean(), mode: id }),
);

export const promptSent = defineEvent("turn", "prompt.sent", 1, z.strictObject({ input_id: id, source: z.enum(["turn", "steer"]), text: z.string().max(TEXT_MAX) }));

/** Parts concatenate by message_id in part order. */
export const agentMessage = defineEvent(
  "turn",
  "agent.message",
  1,
  z.strictObject({ message_id: id, part: count, role: z.enum(["assistant", "thought"]), text: z.string().max(MESSAGE_PART_MAX) }),
);

export const agentPlan = defineEvent(
  "turn",
  "agent.plan",
  1,
  z.strictObject({ entries: z.array(z.strictObject({ content: z.string().max(TITLE_MAX), status: z.enum(["pending", "in_progress", "completed"]) })).max(50) }),
);

export const toolStarted = defineEvent(
  "turn",
  "tool.started",
  1,
  z.strictObject({ call_id: id, title: z.string().max(TITLE_MAX), kind: id, input: z.string().max(PREVIEW_MAX) }),
);

export const toolFinished = defineEvent(
  "turn",
  "tool.finished",
  1,
  z.strictObject({
    call_id: id,
    status: z.enum(["completed", "failed"]),
    output: z.string().max(PREVIEW_MAX),
    diffs: z.array(z.strictObject({ path: z.string().max(PATH_MAX), added: count, removed: count })).max(50),
  }),
);

export const permissionDecided = defineEvent(
  "turn",
  "permission.decided",
  1,
  z.strictObject({ call_id: id, title: z.string().max(TITLE_MAX), decision: z.enum(["allow", "deny"]), reason: z.string().max(TITLE_MAX) }),
);

export const stageReported = defineEvent("turn", "stage.reported", 1, StageReport);

export const prRequested = defineEvent("turn", "pr.requested", 1, PrRequest);

/** The session's cumulative cost, written only when it changed. */
export const agentUsage = defineEvent(
  "turn",
  "agent.usage",
  1,
  z.strictObject({ session_cost_usd: z.number().nonnegative(), context_used: count, context_size: count }),
);

export const controlReceived = defineEvent("turn", "control.received", 1, z.strictObject({ control_id: id, control: z.enum(["stop", "cancel", "steer"]) }));

export const driverNotice = defineEvent(
  "turn",
  "driver.notice",
  1,
  z.strictObject({ level: z.enum(["info", "warn", "error"]), code: id, message: z.string().max(SUMMARY_MAX) }),
);

export const driverFinished = defineEvent(
  "turn",
  "driver.finished",
  1,
  z.strictObject({
    stop: StopReason,
    stopped_by: id.nullable(),
    tokens: z.strictObject({ input: count, output: count, cache_read: count, cache_write: count }),
    error: z.string().max(SUMMARY_MAX).nullable(),
  }),
);

export const driverTokens = ({ input, output, cache_read, cache_write }: z.infer<typeof driverFinished.payload>["tokens"]): TurnTokens | null =>
  reportedTokens({ input, output, cacheRead: cache_read, cacheWrite: cache_write });

/** Keeps seq dense. */
export const lineRejected = defineEvent(
  "turn",
  "line.rejected",
  1,
  z.strictObject({ type: z.string().max(64), reason: z.enum(["unknown_type", "bad_payload"]), detail: z.string().max(SUMMARY_MAX) }),
);

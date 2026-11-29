import { z } from "zod";
import type { AttemptNumber, JobId } from "./ids";

export const CONTROL_KINDS = ["steer", "interrupt", "stop"] as const;
export type ControlKind = (typeof CONTROL_KINDS)[number];

/** `<13-digit ms>-<kind>-<8 base32>`. The driver applies control files in sorted name order, so the name sorts by time. */
export const ControlId = z
  .string()
  .regex(/^\d{13}-(steer|interrupt|stop)-[a-z2-7]{8}$/)
  .brand<"ControlId">();
export type ControlId = z.infer<typeof ControlId>;

export const DEADLINE_CONTROL_ID = "deadline";

export const CONTROL_FILE_TYPE = { steer: "steer", interrupt: "cancel", stop: "stop" } as const satisfies { [K in ControlKind]: string };

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

function fnv1a(text: string, basis: number): number {
  let hash = basis;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return hash;
}

/** Deterministic in its inputs, so a retried request names the same file. */
export function controlIdOf(kind: ControlKind, at: Date, requestId: string): ControlId {
  const bits = (BigInt(fnv1a(requestId, 0x811c9dc5)) << 8n) | BigInt(fnv1a(requestId, 0x050c5d1f) & 0xff);
  const suffix = Array.from({ length: 8 }, (_, i) => BASE32[Number((bits >> BigInt(35 - i * 5)) & 31n)]).join("");
  return ControlId.parse(`${String(at.getTime()).padStart(13, "0")}-${kind}-${suffix}`);
}

export function controlKindOf(stoppedBy: string): ControlKind | "deadline" {
  if (stoppedBy === DEADLINE_CONTROL_ID) return "deadline";
  return ControlId.safeParse(stoppedBy).success ? (stoppedBy.split("-")[1] as ControlKind) : "stop";
}

/**
 * One stop per attempt. Attempt 1 keeps Phase 2's key, so every stored stop still dedupes. Later attempts get a prefix, never a
 * suffix: a job id may contain `#` (`github:acme/web#42`), so `control-stop:<job>#2` could name two jobs.
 */
export const stopKey = (job: JobId, attempt: AttemptNumber): string => (attempt === 1 ? `control-stop:${job}` : `control-stop-a${attempt}:${job}`);

export const MESSAGE_TEXT_MAX = 4_000;

/** What the job page's controls send, and what the smokeControl ops task sends through the same submitIntent call. */
export const ControlRequest = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("message"), text: z.string().trim().min(1, "Write a message first.").max(MESSAGE_TEXT_MAX, `Keep the message under ${MESSAGE_TEXT_MAX} characters.`), requestId: z.uuid() }),
  z.strictObject({ action: z.literal("interrupt"), requestId: z.uuid() }),
  z.strictObject({ action: z.literal("stop"), requestId: z.uuid() }),
]);
export type ControlRequest = z.infer<typeof ControlRequest>;

import { z } from "zod";

export const CONTROL_KINDS = ["steer", "interrupt", "stop"] as const;
export type ControlKind = (typeof CONTROL_KINDS)[number];

/** `<13-digit ms>-<kind>-<8 base32>`. The driver applies control files in sorted name order, so the name sorts by time. */
export const ControlId = z
  .string()
  .regex(/^\d{13}-(steer|interrupt|stop)-[a-z2-7]{8}$/)
  .brand<"ControlId">();
export type ControlId = z.infer<typeof ControlId>;

export const DEADLINE_CONTROL_ID = "deadline";

/** The `type` a control file of each kind holds. */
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

/** "deadline" stays the deadline. Phase 1's "ops-stop-<ms>" and any unknown id read as stop. */
export function controlKindOf(stoppedBy: string): ControlKind | "deadline" {
  if (stoppedBy === DEADLINE_CONTROL_ID) return "deadline";
  return ControlId.safeParse(stoppedBy).success ? (stoppedBy.split("-")[1] as ControlKind) : "stop";
}

import { createHash } from "node:crypto";

/**
 * A version 8 UUID hashed from its parts, so a retried request derives the same id. Request ids in the event log are
 * UUIDs, and the webhook and the poll derive one source event's id alike.
 */
export function uuidOf(...parts: readonly (string | number)[]): string {
  const hex = createHash("sha256").update(parts.join("\n")).digest("hex");
  const variant = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

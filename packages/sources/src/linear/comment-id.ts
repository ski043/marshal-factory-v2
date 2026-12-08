import { createHash } from "node:crypto";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

const tagOf = (head: string) => sha256(`factory-comment\n${head}`).slice(0, 12);

const COMMENT_ID = /^([0-9a-f]{8})-([0-9a-f]{4})-4([0-9a-f]{3})-([89ab][0-9a-f]{3})-([0-9a-f]{12})$/;

/**
 * The id the factory creates a Linear comment under, derived from the note's marker, so a replayed write collides with the
 * first instead of posting twice. The last 12 hex digits tag the other 20, so `isFactoryCommentId` knows the factory's own
 * comments without a stored list, even when the API key belongs to the person who answers.
 */
export function linearCommentId(marker: string): string {
  const hex = sha256(`linear-comment\n${marker}`);
  const variant = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  const head = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}`;
  return `${head}-${tagOf(head)}`;
}

export function isFactoryCommentId(id: string): boolean {
  const parts = COMMENT_ID.exec(id.toLowerCase());
  if (!parts) return false;
  const head = `${parts[1]}-${parts[2]}-4${parts[3]}-${parts[4]}`;
  return parts[5] === tagOf(head);
}

/** A label the factory creates, under an id a retried create collides with. */
export const linearLabelId = (organizationId: string, name: string): string => linearCommentId(`label\n${organizationId}\n${name.toLowerCase()}`);

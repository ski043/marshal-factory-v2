import { createHash } from "node:crypto";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

const tagOf = (head: string) => sha256(`factory-comment\n${head}`).slice(0, 12);

const TAGGED_UUID = /^([0-9a-f]{8})-([0-9a-f]{4})-4([0-9a-f]{3})-([89ab][0-9a-f]{3})-([0-9a-f]{12})$/;

function selfTaggedUuid(seed: string): string {
  const hex = sha256(seed);
  const variant = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  const head = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}`;
  return `${head}-${tagOf(head)}`;
}

export const linearCommentId = (marker: string): string => selfTaggedUuid(`linear-comment\n${marker}`);

export const linearLabelId = (organizationId: string, name: string): string => selfTaggedUuid(`linear-label\n${organizationId}\n${name.toLowerCase()}`);

export function isFactoryCommentId(id: string): boolean {
  const parts = TAGGED_UUID.exec(id.toLowerCase());
  if (!parts) return false;
  const head = `${parts[1]}-${parts[2]}-4${parts[3]}-${parts[4]}`;
  return parts[5] === tagOf(head);
}

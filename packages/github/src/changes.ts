import { createHash } from "node:crypto";
import { z } from "zod";
import { GitSha } from "./http";

export const FILE_MODES = ["100644", "100755", "120000"] as const;
export type FileMode = (typeof FILE_MODES)[number];

const unsafeSegment = (segment: string) => segment === "" || segment === "." || segment === ".." || segment.toLowerCase() === ".git";

export const RepoPath = z
  .string()
  .min(1)
  .max(4096)
  .refine((path) => !path.includes("\0") && !path.split("/").some(unsafeSegment), "expected a relative path inside the repo, outside .git");

const Written = z.strictObject({ path: RepoPath, mode: z.enum(FILE_MODES), contentBase64: z.base64() });
const Deleted = z.strictObject({ path: RepoPath, deleted: z.literal(true) });
export const ChangedFile = z.union([Written, Deleted]);
export type ChangedFile = z.infer<typeof ChangedFile>;

/** Every file that differs from baseSha, read from the sandbox. A symlink (120000) carries its target as content. */
export const ChangeSet = z
  .strictObject({ baseSha: GitSha, files: z.array(ChangedFile).readonly(), truncated: z.boolean() })
  .refine((set) => new Set(set.files.map((file) => file.path)).size === set.files.length, "a path appears twice");
export type ChangeSet = z.infer<typeof ChangeSet>;

export const blobSha = (content: Buffer) =>
  createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex");

/** Order-independent, so a repeat of the same change set always hashes the same. */
export function changeSetDigest(set: ChangeSet): string {
  const files = [...set.files]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((file) => ("deleted" in file ? [file.path, null] : [file.path, file.mode, file.contentBase64]));
  return createHash("sha256").update(JSON.stringify([set.baseSha, files])).digest("hex");
}

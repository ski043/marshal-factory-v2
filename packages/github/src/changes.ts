import { CHANGE_LIMITS } from "@factory/core";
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

const sizeOf = (file: ChangedFile) => ("deleted" in file ? 0 : Buffer.byteLength(file.contentBase64, "base64"));

/** A symlink (120000) carries its target as content. */
export const ChangeSet = z
  .strictObject({ baseSha: GitSha, files: z.array(ChangedFile).max(CHANGE_LIMITS.maxFiles).readonly(), truncated: z.boolean() })
  .refine((set) => new Set(set.files.map((file) => file.path)).size === set.files.length, "a path appears twice")
  .refine((set) => set.files.every((file) => sizeOf(file) <= CHANGE_LIMITS.maxFileBytes), `a file is larger than ${CHANGE_LIMITS.maxFileBytes} bytes`)
  .refine((set) => set.files.reduce((total, file) => total + sizeOf(file), 0) <= CHANGE_LIMITS.maxBytes, `the files add up to more than ${CHANGE_LIMITS.maxBytes} bytes`);
export type ChangeSet = z.infer<typeof ChangeSet>;

/**
 * The repo's `.github` directory holds its workflows and the config GitHub acts on (CODEOWNERS, dependabot,
 * actions), so the factory never writes there. The first segment is compared folded: case, compatibility
 * forms, combining marks, invisible characters and the trailing dots and spaces some filesystems drop.
 */
const folded = (segment: string) =>
  segment
    .normalize("NFKD")
    .replace(/[\p{M}\p{Default_Ignorable_Code_Point}]/gu, "")
    .toLowerCase()
    .replaceAll("ı", "i")
    .replace(/[. ]+$/, "");

export const isGitHubPath = (path: string) => folded(path.split("/")[0] ?? "") === ".github";

export const gitHubPaths = (set: ChangeSet) => set.files.map((file) => file.path).filter(isGitHubPath);

export const blobSha = (content: Buffer) =>
  createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex");

export function changeSetDigest(set: ChangeSet): string {
  const files = [...set.files]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((file) => ("deleted" in file ? [file.path, null] : [file.path, file.mode, file.contentBase64]));
  return createHash("sha256").update(JSON.stringify([set.baseSha, files])).digest("hex");
}

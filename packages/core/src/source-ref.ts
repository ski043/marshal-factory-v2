import { z } from "zod";
import { type JobId, jobId, RepoFullName, sourceOf } from "./ids";

/** The source thread a job came from. The job id encodes it, so it is never stored. */
export const SourceRef = z.strictObject({ source: z.literal("github"), repo: RepoFullName, number: z.number().int().positive() });
export type SourceRef = z.infer<typeof SourceRef>;
export type ExternalSource = SourceRef["source"];

const GITHUB_THREAD = /^([\w.-]+\/[\w.-]+)#([1-9]\d{0,14})$/;

export const externalIdOf = (ref: SourceRef): string => `${ref.repo}#${ref.number}`;

export const jobIdOf = (ref: SourceRef): JobId => jobId(ref.source, externalIdOf(ref));

export function sourceRefOf(job: JobId): SourceRef | null {
  if (sourceOf(job) !== "github") return null;
  const thread = GITHUB_THREAD.exec(job.slice("github:".length));
  if (!thread) return null;
  return { source: "github", repo: RepoFullName.parse(thread[1]), number: Number(thread[2]) };
}

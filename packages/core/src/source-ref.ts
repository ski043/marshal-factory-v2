import { z } from "zod";
import { type JobId, jobId, RepoFullName, sourceOf } from "./ids";

export const GithubRef = z.strictObject({ source: z.literal("github"), repo: RepoFullName, number: z.number().int().positive() });
export type GithubRef = z.infer<typeof GithubRef>;
/** The issue's UUID, not its `FAC-12` identifier: the UUID survives a move between teams and still reads once the issue is archived. */
export const LinearRef = z.strictObject({ source: z.literal("linear"), issue: z.uuid() });

/** The source thread a job came from. The job id encodes it, so it is never stored. */
export const SourceRef = z.discriminatedUnion("source", [GithubRef, LinearRef]);
export type SourceRef = z.infer<typeof SourceRef>;
export type ExternalSource = SourceRef["source"];
export type RefOf<S extends ExternalSource> = Extract<SourceRef, { source: S }>;

const GITHUB_THREAD = /^([\w.-]+\/[\w.-]+)#([1-9]\d{0,14})$/;

export function externalIdOf(ref: SourceRef): string {
  switch (ref.source) {
    case "github":
      return `${ref.repo}#${ref.number}`;
    case "linear":
      return ref.issue;
  }
}

export const jobIdOf = (ref: SourceRef): JobId => jobId(ref.source, externalIdOf(ref));

const REF_OF: { readonly [S in ExternalSource]: (externalId: string) => RefOf<S> | null } = {
  github(externalId) {
    const thread = GITHUB_THREAD.exec(externalId);
    return thread ? { source: "github", repo: RepoFullName.parse(thread[1]), number: Number(thread[2]) } : null;
  },
  linear(externalId) {
    const ref = LinearRef.safeParse({ source: "linear", issue: externalId });
    return ref.success ? ref.data : null;
  },
};

const isExternal = (source: string): source is ExternalSource => Object.hasOwn(REF_OF, source);

export function sourceRefOf(job: JobId): SourceRef | null {
  const source = sourceOf(job);
  return isExternal(source) ? REF_OF[source](job.slice(source.length + 1)) : null;
}

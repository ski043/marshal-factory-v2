import { bugbotReviewOf, classifyChecks, DEFAULT_NO_CI_GRACE_MS, fitSnapshot, nothingReported, type PrObservation, type PrSnapshot, type RepoFullName, SNAPSHOT_LIMITS } from "@factory/core";
import type { PrReader } from "@factory/github";

export interface ObserveOptions {
  seenAt: ReadonlyMap<string, Date> | undefined;
  now: () => Date;
}

/** At most GITHUB_READS.fullObserve requests: the rules are read only once nothing reported past the grace, the one case they decide. */
export async function observePr(reader: PrReader, repo: RepoFullName, number: number, { seenAt, now }: ObserveOptions): Promise<PrObservation> {
  const { changedFiles, baseBranch, ...pull } = await reader.pull(repo, number);
  const [checks, reviews, files] = await Promise.all([reader.checks(repo, pull.headSha), reader.reviews(repo, number), reader.files(repo, number)]);
  const at = now();
  const headSeenAt = seenAt?.get(pull.headSha) ?? at;
  const pastGrace = at.getTime() - headSeenAt.getTime() >= DEFAULT_NO_CI_GRACE_MS;
  const required = checks.kind === "read" && nothingReported(checks.value) && pastGrace ? await reader.requiredChecks(repo, baseBranch) : null;
  const classified: PrSnapshot["checks"] = checks.kind === "read" ? { kind: "read", value: classifyChecks({ ...checks.value, required }, headSeenAt, at) } : checks;
  return fitSnapshot({
    ...pull,
    at,
    checks: classified,
    bugbot: checks.kind === "read" ? bugbotReviewOf(checks.value.runs) : { state: "pending" },
    reviews,
    files,
    // GitHub may leave changed_files unset; a full page then may hide more.
    filesTruncated: changedFiles === null ? files.length >= SNAPSHOT_LIMITS.files : changedFiles > files.length,
  });
}

/** The pull alone, for a mergeability GitHub had not computed. Null when the head moved: that needs a full read. */
export async function rereadPull(reader: PrReader, repo: RepoFullName, previous: PrObservation, now: () => Date): Promise<PrObservation | null> {
  const { changedFiles: _c, baseBranch: _b, ...pull } = await reader.pull(repo, previous.number);
  return pull.headSha === previous.headSha ? { ...previous, ...pull, at: now() } : null;
}

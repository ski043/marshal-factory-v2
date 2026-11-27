import { bugbotReviewOf, classifyChecks, nothingReported, type PrObservation, type PrSnapshot, type RepoFullName } from "@factory/core";
import type { PrReader } from "@factory/github";

export interface ObserveOptions {
  /** This run's earlier read: a mergeability re-read keeps the rest of it while the head is unchanged. */
  previous: PrObservation | null;
  /** When the factory first saw each head; NO_CI_GRACE counts from there, or from this read for a head never seen. */
  seenAt: ReadonlyMap<string, Date> | undefined;
  now: () => Date;
}

/** Reads only (contract §5.1): the pull, the checks at its head, its reviews and files. Writes nothing. */
export async function observePr(reader: PrReader, repo: RepoFullName, number: number, { previous, seenAt, now }: ObserveOptions): Promise<PrObservation> {
  const pull = await reader.pull(repo, number);
  if (previous && previous.number === number && previous.headSha === pull.headSha) return { ...previous, ...pull, at: now() };
  const [checks, reviews, files] = await Promise.all([reader.checks(repo, pull.headSha), reader.reviews(repo, number), reader.files(repo, number)]);
  const at = now();
  const required = checks.kind === "read" && nothingReported(checks.value) ? await reader.requiredChecks(repo, pull.baseRef) : null;
  const classified: PrSnapshot["checks"] = checks.kind === "read" ? { kind: "read", value: classifyChecks({ ...checks.value, required }, seenAt?.get(pull.headSha) ?? at, at) } : checks;
  return {
    ...pull,
    at,
    checks: classified,
    bugbot: checks.kind === "read" ? bugbotReviewOf(checks.value.runs) : { state: "pending" },
    reviews,
    files: files.files,
    filesTruncated: files.truncated,
  };
}

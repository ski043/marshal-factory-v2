import {
  bugbotReviewOf,
  type CheckEvidence,
  classifyChecks,
  DEFAULT_NO_CI_GRACE_MS,
  type Evidence,
  EVIDENCE_MAX,
  type EvidenceNeed,
  fitSnapshot,
  missingPermissionText,
  nothingReported,
  type PrObservation,
  type PrSnapshot,
  type Readable,
  type RepoFullName,
  reviewEvidenceOf,
  SNAPSHOT_LIMITS,
  untrusted,
} from "@factory/core";
import type { CheckRunDetail, PrReader } from "@factory/github";
import { readFailureOf } from "./read-failure";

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

/** A read that failed for one check costs that check its excerpt, not the turn; a bug still throws. */
async function orNote<T>(read: () => Promise<Readable<T>>, what: string): Promise<{ value: T; note: null } | { value: null; note: string }> {
  try {
    const got = await read();
    return got.kind === "read" ? { value: got.value, note: null } : { value: null, note: `The ${what} is missing: ${missingPermissionText(got)}.` };
  } catch (error) {
    if (!readFailureOf(error)) throw error;
    return { value: null, note: `The ${what} could not be read: ${error instanceof Error ? error.message : String(error)}.` };
  }
}

const GITHUB_ACTIONS = "github-actions";

async function checkEvidence(reader: PrReader, repo: RepoFullName, detail: CheckRunDetail): Promise<CheckEvidence> {
  const actions = detail.app === GITHUB_ACTIONS;
  const [annotations, log] = await Promise.all([
    detail.output.annotationsCount > 0 ? orNote(() => reader.annotations(repo, detail.id), "annotation list") : Promise.resolve({ value: [], note: null }),
    actions ? orNote(() => reader.jobLogTail(repo, detail.id, EVIDENCE_MAX.logLines), "Actions log tail") : Promise.resolve({ value: null, note: null }),
  ]);
  const listed = (annotations.value ?? []).slice(0, EVIDENCE_MAX.annotations).map((a) => `${a.path}:${a.line}: ${a.message.replace(/\s+/g, " ").slice(0, 300)}`);
  const head = listed.length > 0 ? untrusted(`Annotations:\n${listed.join("\n")}`, EVIDENCE_MAX.check / 2, EVIDENCE_MAX.annotations + 1) : "";
  const room = EVIDENCE_MAX.check - head.length - 1;
  const summary = [detail.output.title, detail.output.summary, detail.output.text].filter((t): t is string => !!t?.trim()).join("\n");
  const body = actions ? (log.value ?? summary) : summary ? `Summary only (not a GitHub Actions log):\n${summary}` : "";
  const excerpt = untrusted([head, body].filter(Boolean).join("\n"), head.length + Math.max(0, room));
  const notes = [annotations.note, log.note].filter((n): n is string => n !== null);
  return { name: untrusted(detail.name, 200, 1), conclusion: untrusted(detail.conclusion ?? "unknown", 50, 1), job: actions ? detail.id : null, excerpt, note: notes.length > 0 ? notes.join(" ") : null };
}

/**
 * CI evidence for the failed checks at a head: one listing of the check runs, then annotations and an Actions log
 * tail for at most EVIDENCE_MAX.checks of them (GITHUB_READS.ciEvidence GETs). Every excerpt passes `untrusted`.
 */
export async function collectEvidence(reader: PrReader, repo: RepoFullName, need: EvidenceNeed): Promise<Evidence> {
  if (need.kind === "review") {
    const comments = await reader.reviewComments(repo, need.number, need.review.id);
    return { kind: "review", review: reviewEvidenceOf(need.review, comments, null) };
  }
  const listing = await reader.checkRunDetails(repo, need.head);
  const details = new Map(listing.kind === "read" ? listing.value.map((d) => [d.id, d]) : []);
  const readable = need.failed.flatMap((f) => (f.runId !== null && details.has(f.runId) ? [details.get(f.runId) as CheckRunDetail] : []));
  const read = readable.slice(0, EVIDENCE_MAX.checks);
  const checks = await Promise.all(read.map((d) => checkEvidence(reader, repo, d)));
  const unread = need.failed.filter((f) => !read.some((d) => d.id === f.runId)).map((f) => untrusted(f.name, 200, 1));
  const unavailable = listing.kind === "missing_permission" ? `${missingPermissionText(listing)}.` : null;
  return { kind: "ci", ci: { checks, unread, unavailable } };
}

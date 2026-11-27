import { MERGE_METHODS, type MergeMethod, RepoFullName, SNAPSHOT_LIMITS } from "@factory/core";
import { type AppCredentials, type Fetch, gitHubApp, GitHubError, GRANTS, GraphQLRefused, prReader, prTitle, type RetryPolicy, type RevertPull } from "@factory/github";
import { z } from "zod";
import { readFailureOf } from "../job/read-failure";

const PrNumber = z.number().int().positive();
export const SpikeRevertInput = z.strictObject({
  repo: RepoFullName.default(RepoFullName.parse("ski043/marshal-factory-demo")),
  /** One merged PR per merge method covers them all; one PR covers the method it was merged with. */
  number: z.union([PrNumber, z.array(PrNumber).nonempty()]),
});
export type SpikeRevertInput = z.input<typeof SpikeRevertInput>;

/** `subset` is null when either list may be cut at the first page of files, so the check is not exact. */
type Files = { original: string[]; revert: string[]; subset: boolean | null };
export type SpikeAnswer =
  | { outcome: "created" | "found"; revert: RevertPull; files: Files }
  /** A revert someone else opened, such as GitHub's Revert button: it proves nothing about the App, and the spike opens no second one. */
  | { outcome: "found_foreign"; revert: RevertPull; author: string | null }
  | { outcome: "refused"; messages: string[] }
  | { outcome: "not_merged" };
export type SpikePr = { number: number; title: string; method: MergeMethod | null; mergeSha: string | null } & SpikeAnswer;
type MethodResult = "reverted" | "refused" | "untested" | "not_allowed";

export const spikeMarker = (repo: RepoFullName, number: number) => `<!-- factory:revert-spike:${repo}#${number} -->`;

/** GitHub's words, without our prefix: the GraphQL error messages, or the REST message. */
function refusalMessages(error: unknown): string[] {
  if (error instanceof GraphQLRefused) return error.errors.map((e) => (e.type ? `${e.type}: ${e.message}` : e.message));
  if (error instanceof GitHubError) return [error.githubMessage ?? error.message];
  return [error instanceof Error ? error.message : String(error)];
}

/**
 * Proves whether an installation token can call `revertPullRequest` (P2-17's spike). It reads each merged PR, finds a
 * revert it opened before by marker or GitHub's revert branch, and only then asks GitHub for one. It never merges.
 */
export async function spikeRevert(credentials: AppCredentials, input: z.output<typeof SpikeRevertInput>, fetchFn: Fetch = fetch, retry?: RetryPolicy) {
  const reader = prReader(credentials, fetchFn, retry);
  const bot = await gitHubApp(credentials, { fetch: fetchFn }).botLogin();
  const { repo } = input;
  const numbers = typeof input.number === "number" ? [input.number] : input.number;
  let allowed: MergeMethod[] = [];
  const prs: SpikePr[] = [];
  for (const number of numbers) {
    const target = await reader.revertTarget(repo, number);
    allowed = target.allowed;
    const facts = { number, title: target.title, method: target.method, mergeSha: target.mergeSha };
    if (!target.merged) {
      prs.push({ ...facts, outcome: "not_merged" });
      continue;
    }
    const marker = spikeMarker(repo, number);
    let answer: { outcome: "created" | "found"; revert: RevertPull };
    const found = await reader.findRevert(repo, number, marker, { anyBranch: true });
    if (found && found.author !== bot) {
      const { author, ...revert } = found;
      prs.push({ ...facts, outcome: "found_foreign", revert, author });
      continue;
    }
    if (found) answer = { outcome: "found", revert: { number: found.number, url: found.url, headRef: found.headRef, headSha: found.headSha } };
    else {
      try {
        const body = `Revert spike for #${number}: proves an installation token can call revertPullRequest. Nothing merges this PR.\n\n${marker}`;
        answer = { outcome: "created", revert: await reader.revert(repo, target, { title: prTitle(`Revert "${target.title}" (#${number})`), body }) };
      } catch (error) {
        if (readFailureOf(error) !== "refused") throw error;
        prs.push({ ...facts, outcome: "refused", messages: refusalMessages(error) });
        continue;
      }
    }
    const [original, revert] = await Promise.all([reader.files(repo, number), reader.files(repo, answer.revert.number)]);
    const originalPaths = original.map((f) => f.path);
    const revertPaths = revert.map((f) => f.path);
    const exact = original.length < SNAPSHOT_LIMITS.files && revert.length < SNAPSHOT_LIMITS.files;
    const subset = exact ? revertPaths.every((path) => originalPaths.includes(path)) : null;
    prs.push({ ...facts, ...answer, files: { original: originalPaths, revert: revertPaths, subset } });
  }
  const byMethod = Object.fromEntries(
    MERGE_METHODS.map((method): [MergeMethod, MethodResult] => {
      if (!allowed.includes(method)) return [method, "not_allowed"];
      const tried = prs.filter((pr) => pr.method === method && (pr.outcome === "created" || pr.outcome === "found" || pr.outcome === "refused"));
      if (tried.length === 0) return [method, "untested"];
      return [method, tried.every((pr) => pr.outcome !== "refused") ? "reverted" : "refused"];
    }),
  ) as Record<MergeMethod, MethodResult>;
  return { repo, grant: { name: "revert", permissions: GRANTS.revert }, allowed, byMethod, prs, reads: reader.reads() };
}

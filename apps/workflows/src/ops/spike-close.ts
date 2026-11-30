import { RepoFullName } from "@factory/core";
import { type AppCredentials, type CloseAnswer, type Fetch, gitHubApp, GitHubError, GRANTS, prReader, type RetryPolicy } from "@factory/github";
import { z } from "zod";
import { readFailureOf } from "../job/read-failure";

export const SpikeCloseInput = z.strictObject({
  repo: RepoFullName.default(RepoFullName.parse("ski043/marshal-factory-demo")),
  number: z.number().int().positive(),
});
export type SpikeCloseInput = z.input<typeof SpikeCloseInput>;

export const spikeCloseMarker = (repo: RepoFullName, number: number) => `<!-- factory:close-spike:${repo}#${number} -->`;

type Refused = { outcome: "refused"; status: number | null; message: string };

/** Closes one throwaway PR the way close_pr does: read, comment, then PATCH state=closed with the comment grant. */
export async function spikeClose(credentials: AppCredentials, input: z.output<typeof SpikeCloseInput>, fetchFn: Fetch = fetch, retry?: RetryPolicy) {
  const reader = prReader(credentials, fetchFn, retry);
  const bot = await gitHubApp(credentials, { fetch: fetchFn }).botLogin();
  const { repo, number } = input;
  const before = await reader.pull(repo, number);
  const stale = await reader.close(repo, { number, headSha: "0".repeat(40) }, before, { marker: spikeCloseMarker(repo, number), body: "unused" }, bot);
  let answer: CloseAnswer | Refused;
  try {
    const body = `Close spike: proves an installation token with the comment grant can close a PR. Nothing reopens it.\n\n${spikeCloseMarker(repo, number)}`;
    answer = await reader.close(repo, { number, headSha: before.headSha }, before, { marker: spikeCloseMarker(repo, number), body }, bot);
  } catch (error) {
    if (readFailureOf(error) !== "refused") throw error;
    answer = { outcome: "refused", status: error instanceof GitHubError ? error.status : null, message: error instanceof GitHubError ? (error.githubMessage ?? error.message) : String(error) };
  }
  const after = await reader.pull(repo, number);
  const replay = await reader.close(repo, { number, headSha: before.headSha }, after, { marker: spikeCloseMarker(repo, number), body: "unused" }, bot);
  return {
    repo,
    number,
    grants: { read: GRANTS.prRead, write: GRANTS.comment },
    before: { state: before.state, headSha: before.headSha, author: before.author },
    staleHead: stale,
    answer,
    after: { state: after.state },
    replay,
    reads: reader.reads(),
  };
}

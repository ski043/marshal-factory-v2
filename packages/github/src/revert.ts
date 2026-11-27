import type { MergeMethod, RepoFullName } from "@factory/core";
import { z } from "zod";
import type { Grant } from "./app";
import type { GrantCall } from "./merge";

export type GraphQLCall = <S extends z.ZodType>(repo: RepoFullName, grant: Grant, request: { operation: string; query: string; variables: Record<string, unknown> }, data: S) => Promise<z.output<S>>;

export interface RevertTarget {
  /** The GraphQL node id `revertPullRequest` takes. */
  id: string;
  number: number;
  title: string;
  merged: boolean;
  mergeSha: string | null;
  /**
   * Inferred, since GitHub reports no merge method: two parents is a merge commit, one parent carrying the head
   * commit's message and author date is a rebase (a squash dates its commit at the merge), any other is a squash.
   */
  method: MergeMethod | null;
  /** The methods the repository allows now. */
  allowed: MergeMethod[];
}

export interface RevertPull {
  number: number;
  url: string;
  headRef: string;
  headSha: string;
}

const TARGET = `query RevertTarget($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    mergeCommitAllowed
    squashMergeAllowed
    rebaseMergeAllowed
    pullRequest(number: $number) {
      id
      number
      title
      merged
      mergeCommit { oid message authoredDate parents(first: 2) { totalCount } }
      commits(last: 1) { nodes { commit { message authoredDate } } }
    }
  }
}`;

const Target = z.object({
  repository: z.object({
    mergeCommitAllowed: z.boolean(),
    squashMergeAllowed: z.boolean(),
    rebaseMergeAllowed: z.boolean(),
    pullRequest: z.object({
      id: z.string().min(1),
      number: z.number().int().positive(),
      title: z.string(),
      merged: z.boolean(),
      mergeCommit: z.object({ oid: z.string(), message: z.string(), authoredDate: z.string(), parents: z.object({ totalCount: z.number().int() }) }).nullable(),
      commits: z.object({ nodes: z.array(z.object({ commit: z.object({ message: z.string(), authoredDate: z.string() }) })) }),
    }),
  }),
});

const REVERT = `mutation RevertPull($input: RevertPullRequestInput!) {
  revertPullRequest(input: $input) { revertPullRequest { number url headRefName headRefOid } }
}`;

const Reverted = z.object({ revertPullRequest: z.object({ revertPullRequest: z.object({ number: z.number().int().positive(), url: z.string(), headRefName: z.string(), headRefOid: z.string() }) }) });

const Listed = z.array(
  z.object({ number: z.number().int().positive(), html_url: z.string(), body: z.string().nullish(), head: z.object({ ref: z.string(), sha: z.string() }), user: z.object({ login: z.string() }).nullable() }),
);
/** The contract's window: the newest 30 PRs of any state. */
const FIND_WINDOW = 30;

export async function revertTarget(graphql: GraphQLCall, repo: RepoFullName, number: number): Promise<RevertTarget> {
  const [owner, name] = repo.split("/");
  const { repository } = await graphql(repo, "prRead", { operation: "RevertTarget", query: TARGET, variables: { owner, name, number } }, Target);
  const pull = repository.pullRequest;
  const allowed: MergeMethod[] = [
    ...(repository.squashMergeAllowed ? (["squash"] as const) : []),
    ...(repository.mergeCommitAllowed ? (["merge"] as const) : []),
    ...(repository.rebaseMergeAllowed ? (["rebase"] as const) : []),
  ];
  const commit = pull.merged ? pull.mergeCommit : null;
  const head = pull.commits.nodes.at(-1)?.commit;
  const rebased = commit?.message === head?.message && commit?.authoredDate === head?.authoredDate;
  const method: MergeMethod | null = !commit ? null : commit.parents.totalCount > 1 ? "merge" : rebased ? "rebase" : "squash";
  return { id: pull.id, number: pull.number, title: pull.title, merged: pull.merged, mergeSha: commit?.oid ?? null, method, allowed };
}

/** GraphQL `revertPullRequest`: GitHub creates the revert branch and opens the PR. It has no idempotency key, so callers find first. */
export async function revertPullRequest(graphql: GraphQLCall, repo: RepoFullName, target: Pick<RevertTarget, "id">, text: { title: string; body: string }): Promise<RevertPull> {
  const input = { pullRequestId: target.id, title: text.title, body: text.body };
  const { revertPullRequest: payload } = await graphql(repo, "revert", { operation: "RevertPull", query: REVERT, variables: { input } }, Reverted);
  const pull = payload.revertPullRequest;
  return { number: pull.number, url: pull.url, headRef: pull.headRefName, headSha: pull.headRefOid };
}

export interface FindRevert {
  /** Also GitHub's own revert branch `revert-<n>-…`, which a human's Revert button opens. */
  anyBranch?: boolean;
  /** Only a PR this login opened: anyone can paste a marker into a body. */
  author?: string;
}

/** A revert of `number` among the newest PRs: one whose body carries `marker`, narrowed by `options`. */
export async function findRevert(call: GrantCall, repo: RepoFullName, number: number, marker: string, options: FindRevert = {}): Promise<(RevertPull & { author: string | null }) | null> {
  const pulls = await call(repo, "prRead", { method: "GET", path: `/pulls?state=all&sort=created&direction=desc&per_page=${FIND_WINDOW}` }, Listed);
  const found = pulls.find(
    (p) => p.number !== number && (options.author === undefined || p.user?.login === options.author) && (p.body?.includes(marker) || (options.anyBranch && p.head.ref.startsWith(`revert-${number}-`))),
  );
  return found ? { number: found.number, url: found.html_url, headRef: found.head.ref, headSha: found.head.sha, author: found.user?.login ?? null } : null;
}

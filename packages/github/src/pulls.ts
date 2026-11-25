import { PR_BODY_MAX, PR_TITLE_MAX, RepoFullName } from "@factory/core";
import { z } from "zod";
import type { GitHubApp } from "./app";
import { ChangeSet } from "./changes";
import { type Fetch, GitHubError, GitSha, gitHubCall, RATE_LIMIT_RETRY, type RetryPolicy, repoPath } from "./http";
import { type BranchHeads, FactoryBranch, pushChanges, type Refused, refusalOf, type Secret } from "./push";
import { prBody, prTitle } from "./text";

export const PrTarget = z.object({
  repo: RepoFullName,
  base: z.object({ branch: z.string().min(1).max(200), sha: GitSha }),
  head: z.object({ branch: FactoryBranch }),
  title: z
    .string()
    .trim()
    .min(1)
    .max(PR_TITLE_MAX)
    .refine((title) => !/[\u0000-\u001f\u007f\u2028\u2029]/.test(title), "a PR title is one line with no control characters"),
  body: z.string().max(PR_BODY_MAX),
});
export type PrTarget = z.input<typeof PrTarget>;

export type PrOutcome =
  | { kind: "pr"; number: number; url: string; headSha: string; commit: "created" | "unchanged"; pr: "opened" | "existing" }
  | Refused;

export interface PullRequests {
  openOrUpdate(target: PrTarget, changes: unknown, heads: BranchHeads): Promise<PrOutcome>;
}

export interface PullRequestOptions {
  /** Values that must never reach GitHub, such as the model credential the sandbox holds. */
  secrets?: readonly Secret[];
  retry?: RetryPolicy;
}

const Pull = z.object({ number: z.number().int().positive(), html_url: z.url() });

export function pullRequests(app: GitHubApp, fetchFn: Fetch = fetch, options: PullRequestOptions = {}): PullRequests {
  const retry = options.retry ?? RATE_LIMIT_RETRY;
  return {
    async openOrUpdate(rawTarget, rawChanges, heads) {
      const parsed = PrTarget.parse(rawTarget);
      const changes = ChangeSet.parse(rawChanges);
      if (changes.baseSha !== parsed.base.sha) throw new Error(`The change set is against ${changes.baseSha}, but the PR's base is ${parsed.base.sha}`);
      const refused = refusalOf(changes, [parsed.title, parsed.body], options.secrets ?? []);
      if (refused) return refused;
      const target = { ...parsed, title: prTitle(parsed.title), body: prBody(parsed.body) };

      const installation = await app.installationId(target.repo);
      const push = await app.token(target.repo, "push", installation);
      const pushed = await pushChanges(fetchFn, push.token, {
        repo: target.repo,
        baseSha: target.base.sha,
        branch: target.head.branch,
        title: target.title,
        changes,
        heads,
        botLogin: app.botLogin,
        retry,
      });
      if (pushed.kind === "refused") return pushed;

      const pulls = await app.token(target.repo, "pullRequests", installation);
      const pr = await findOrOpen(fetchFn, pulls.token, target, retry);
      return { kind: "pr", number: pr.number, url: pr.html_url, headSha: pushed.headSha, commit: pushed.commit, pr: pr.state };
    },
  };
}

async function findOrOpen(fetchFn: Fetch, token: string, target: z.output<typeof PrTarget>, retry: RetryPolicy) {
  const authorization = `token ${token}`;
  const owner = target.repo.slice(0, target.repo.indexOf("/"));
  const find = async () => {
    const query = new URLSearchParams({ head: `${owner}:${target.head.branch}`, base: target.base.branch, state: "open", per_page: "1" });
    const [found] = await gitHubCall(fetchFn, { method: "GET", path: `${repoPath(target.repo)}/pulls?${query}`, authorization }, z.array(Pull), retry);
    return found;
  };
  const existing = await find();
  if (existing) return { ...existing, state: "existing" as const };
  try {
    const body = { title: target.title, body: target.body, head: target.head.branch, base: target.base.branch };
    const opened = await gitHubCall(fetchFn, { method: "POST", path: `${repoPath(target.repo)}/pulls`, authorization, body }, Pull, retry);
    return { ...opened, state: "opened" as const };
  } catch (error) {
    const raced = error instanceof GitHubError && error.status === 422 ? await find() : undefined;
    if (raced) return { ...raced, state: "existing" as const };
    throw error;
  }
}

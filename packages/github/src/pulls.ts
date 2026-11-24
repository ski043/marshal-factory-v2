import { RepoFullName } from "@factory/core";
import { z } from "zod";
import type { GitHubApp } from "./app";
import { ChangeSet } from "./changes";
import { type Fetch, GitHubError, GitSha, gitHubCall, repoPath } from "./http";
import { FactoryBranch, type PushRefusal, pushChanges } from "./push";

/** The part of the turn's PrHandoff the push reads. Every field comes from rows, never from the agent's payload. */
export const PrTarget = z.object({
  repo: RepoFullName,
  base: z.object({ branch: z.string().min(1).max(200), sha: GitSha }),
  head: z.object({ branch: FactoryBranch }),
  title: z.string().trim().min(1).max(256),
  body: z.string().max(60_000),
});
export type PrTarget = z.input<typeof PrTarget>;

export type PrOutcome =
  | { kind: "pr"; number: number; url: string; headSha: string; commit: "created" | "unchanged"; pr: "opened" | "existing" }
  | { kind: "refused"; reason: PushRefusal; detail: string };

export interface PullRequests {
  /**
   * Git Data API: blobs, a tree on base.sha, a commit, then create or fast-forward refs/heads/<head>. Then it finds the open PR by head
   * or opens one. A repeat with the same change set writes nothing.
   */
  openOrUpdate(target: PrTarget, changes: unknown, ownedHeads?: readonly string[]): Promise<PrOutcome>;
}

const Pull = z.object({ number: z.number().int().positive(), html_url: z.url() });

export function pullRequests(app: GitHubApp, fetchFn: Fetch = fetch): PullRequests {
  return {
    async openOrUpdate(rawTarget, rawChanges, ownedHeads = []) {
      const target = PrTarget.parse(rawTarget);
      const changes = ChangeSet.parse(rawChanges);
      if (changes.baseSha !== target.base.sha) throw new Error(`The change set is against ${changes.baseSha}, but the PR's base is ${target.base.sha}`);

      const installation = await app.installationId(target.repo);
      const push = await app.token(target.repo, "push", installation);
      const pushed = await pushChanges(fetchFn, push.token, {
        repo: target.repo,
        baseSha: target.base.sha,
        branch: target.head.branch,
        title: target.title,
        changes,
        ownedHeads,
      });
      if (pushed.kind === "refused") return pushed;

      const pulls = await app.token(target.repo, "pullRequests", installation);
      const pr = await findOrOpen(fetchFn, pulls.token, target);
      return { kind: "pr", number: pr.number, url: pr.html_url, headSha: pushed.headSha, commit: pushed.commit, pr: pr.state };
    },
  };
}

async function findOrOpen(fetchFn: Fetch, token: string, target: z.output<typeof PrTarget>) {
  const authorization = `token ${token}`;
  const owner = target.repo.slice(0, target.repo.indexOf("/"));
  const find = async () => {
    const query = new URLSearchParams({ head: `${owner}:${target.head.branch}`, base: target.base.branch, state: "open", per_page: "1" });
    const [found] = await gitHubCall(fetchFn, { method: "GET", path: `${repoPath(target.repo)}/pulls?${query}`, authorization }, z.array(Pull));
    return found;
  };
  const existing = await find();
  if (existing) return { ...existing, state: "existing" as const };
  try {
    const body = { title: target.title, body: target.body, head: target.head.branch, base: target.base.branch };
    const opened = await gitHubCall(fetchFn, { method: "POST", path: `${repoPath(target.repo)}/pulls`, authorization, body }, Pull);
    return { ...opened, state: "opened" as const };
  } catch (error) {
    const raced = error instanceof GitHubError && error.status === 422 ? await find() : undefined;
    if (raced) return { ...raced, state: "existing" as const };
    throw error;
  }
}

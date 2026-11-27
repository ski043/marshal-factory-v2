import { type CheckRunFact, type CommitStatuses, PR_FILES_MAX, type PrSnapshot, type Readable, type ReadGrant, REVIEW_BODY_MAX, type RepoFullName } from "@factory/core";
import { z } from "zod";
import { type GitHubApp, GrantMissing } from "./app";
import { type Fetch, GITHUB_API, GitHubError, gitHubCall, RATE_LIMIT_RETRY, type RetryPolicy, repoPath } from "./http";

export type PullRead = Pick<PrSnapshot, "number" | "state" | "draft" | "headSha" | "baseRef" | "author" | "mergedSha" | "mergedBy" | "mergeable">;
export type Review = PrSnapshot["reviews"][number];
export interface Annotation {
  path: string;
  line: number;
  level: string;
  message: string;
}

/** GitHub's reads after the PR, each under the narrowest grant. Only the PR's own reads fail outright without their grant. */
export interface PrReader {
  pull(repo: RepoFullName, number: number): Promise<PullRead>;
  checks(repo: RepoFullName, sha: string): Promise<Readable<{ runs: CheckRunFact[]; statuses: CommitStatuses }>>;
  /** The checks the base's rulesets require. A plan without rules reads as none required. */
  requiredChecks(repo: RepoFullName, branch: string): Promise<string[]>;
  reviews(repo: RepoFullName, number: number): Promise<Review[]>;
  files(repo: RepoFullName, number: number): Promise<{ files: PrSnapshot["files"]; truncated: boolean }>;
  annotations(repo: RepoFullName, checkRunId: number): Promise<Readable<Annotation[]>>;
  jobLogTail(repo: RepoFullName, jobId: number, lines: number): Promise<Readable<string>>;
  /** GETs and token mints this reader made, for the per-run `github.reads` log line. */
  reads(): { gets: number; mints: number };
}

const Pull = z.object({
  number: z.number().int().positive(),
  state: z.enum(["open", "closed"]),
  draft: z.boolean().default(false),
  merged: z.boolean(),
  merge_commit_sha: z.string().nullish(),
  merged_by: z.object({ login: z.string() }).nullish(),
  mergeable: z.boolean().nullable(),
  user: z.object({ login: z.string() }),
  head: z.object({ sha: z.string() }),
  base: z.object({ ref: z.string() }),
});
const CheckRuns = z.object({ total_count: z.number(), check_runs: z.array(z.object({ id: z.number(), name: z.string(), status: z.string(), conclusion: z.string().nullable() })) });
const Statuses = z.object({ total_count: z.number(), statuses: z.array(z.object({ context: z.string(), state: z.string() })) });
const Rules = z.array(z.object({ type: z.string(), parameters: z.object({ required_status_checks: z.array(z.object({ context: z.string() })).optional() }).optional() }));
const Reviews = z.array(
  z.object({ id: z.number(), user: z.object({ login: z.string(), type: z.string() }).nullable(), state: z.string(), body: z.string().nullable(), submitted_at: z.string().nullish() }),
);
const Files = z.array(z.object({ filename: z.string(), additions: z.number(), deletions: z.number() }));
const Annotations = z.array(z.object({ path: z.string(), start_line: z.number(), annotation_level: z.string(), message: z.string() }));

/** GitHub's rules API answers this on a plan without rulesets (PROVEN on the demo repo), which means nothing can be required. */
const NO_RULES_PLAN = /Upgrade to GitHub Pro/i;
const REVIEW_STATES = { APPROVED: "approved", CHANGES_REQUESTED: "changes_requested", COMMENTED: "commented", DISMISSED: "dismissed" } as const;
const PAGE = 100;

export function prReader(app: GitHubApp, fetchFn: Fetch = fetch, retry: RetryPolicy = RATE_LIMIT_RETRY): PrReader {
  const tokens = new Map<string, Promise<string>>();
  const counts = { gets: 0, mints: 0 };
  const token = (repo: RepoFullName, grant: ReadGrant) => {
    const key = `${repo}#${grant}`;
    let minted = tokens.get(key);
    if (!minted) {
      counts.mints++;
      // A refused grant stays refused for the reader's life; any other failure is minted again on the next read.
      minted = app.token(repo, grant).then(
        (t) => t.token,
        (error: unknown) => {
          if (!(error instanceof GrantMissing)) tokens.delete(key);
          throw error;
        },
      );
      tokens.set(key, minted);
    }
    return minted;
  };
  const get = async <S extends z.ZodType>(repo: RepoFullName, grant: ReadGrant, path: string, schema: S) => {
    const authorization = `token ${await token(repo, grant)}`;
    counts.gets++;
    return gitHubCall(fetchFn, { method: "GET", path: `${repoPath(repo)}${path}`, authorization }, schema, retry);
  };
  const readable = async <T>(read: () => Promise<T>): Promise<Readable<T>> => {
    try {
      return { kind: "read", value: await read() };
    } catch (error) {
      if (!(error instanceof GrantMissing) || error.grant === "prRead") throw error;
      return { kind: "missing_permission", grant: error.grant as ReadGrant, needs: [...error.needs], detail: error.detail.slice(0, 500) };
    }
  };

  return {
    async pull(repo, number) {
      const pull = await get(repo, "prRead", `/pulls/${number}`, Pull);
      return {
        number: pull.number,
        state: pull.merged ? "merged" : pull.state,
        draft: pull.draft,
        headSha: pull.head.sha,
        baseRef: pull.base.ref,
        author: pull.user.login,
        mergedSha: pull.merged ? (pull.merge_commit_sha ?? null) : null,
        mergedBy: pull.merged ? (pull.merged_by?.login ?? null) : null,
        mergeable: pull.mergeable === null ? "unknown" : pull.mergeable ? "mergeable" : "conflicting",
      };
    },
    checks: (repo, sha) =>
      readable(async () => {
        const [runs, statuses] = await Promise.all([
          get(repo, "checksRead", `/commits/${sha}/check-runs?filter=latest&per_page=${PAGE}`, CheckRuns),
          get(repo, "checksRead", `/commits/${sha}/status?per_page=${PAGE}`, Statuses),
        ]);
        return { runs: runs.check_runs, statuses: { totalCount: statuses.total_count, statuses: statuses.statuses } };
      }),
    async requiredChecks(repo, branch) {
      try {
        const rules = await get(repo, "prRead", `/rules/branches/${encodeURIComponent(branch)}`, Rules);
        const checks = rules.filter((r) => r.type === "required_status_checks").flatMap((r) => r.parameters?.required_status_checks ?? []);
        return [...new Set(checks.map((c) => c.context))];
      } catch (error) {
        if (error instanceof GitHubError && error.status === 403 && NO_RULES_PLAN.test(error.message)) return [];
        throw error;
      }
    },
    async reviews(repo, number) {
      const reviews = await get(repo, "prRead", `/pulls/${number}/reviews?per_page=${PAGE}`, Reviews);
      return reviews.flatMap((r) => {
        const state = REVIEW_STATES[r.state as keyof typeof REVIEW_STATES];
        if (!state || !r.submitted_at) return [];
        const by = r.user?.login ?? "ghost";
        return [{ id: r.id, by, human: r.user?.type === "User", state, at: new Date(r.submitted_at).toISOString(), body: (r.body ?? "").slice(0, REVIEW_BODY_MAX) }];
      });
    },
    async files(repo, number) {
      const files: PrSnapshot["files"] = [];
      for (let page = 1; files.length < PR_FILES_MAX; page++) {
        const batch = await get(repo, "prRead", `/pulls/${number}/files?per_page=${PAGE}&page=${page}`, Files);
        files.push(...batch.map((f) => ({ path: f.filename, additions: f.additions, deletions: f.deletions })));
        if (batch.length < PAGE) return { files, truncated: false };
      }
      return { files: files.slice(0, PR_FILES_MAX), truncated: true };
    },
    annotations: (repo, checkRunId) =>
      readable(async () => {
        const annotations = await get(repo, "checksRead", `/check-runs/${checkRunId}/annotations?per_page=${PAGE}`, Annotations);
        return annotations.map((a) => ({ path: a.path, line: a.start_line, level: a.annotation_level, message: a.message }));
      }),
    jobLogTail: (repo, jobId, lines) =>
      readable(async () => {
        const authorization = `token ${await token(repo, "logs")}`;
        counts.gets++;
        // The logs endpoint answers with a redirect to a plain-text download, not JSON.
        const path = `${repoPath(repo)}/actions/jobs/${jobId}/logs`;
        const response = await fetchFn(`${GITHUB_API}${path}`, { method: "GET", headers: { accept: "application/vnd.github+json", authorization, "user-agent": "marshal-factory" } });
        if (!response.ok) throw new GitHubError(response.status, "GET", path, "");
        return (await response.text()).split("\n").slice(-lines).join("\n");
      }),
    reads: () => ({ ...counts }),
  };
}

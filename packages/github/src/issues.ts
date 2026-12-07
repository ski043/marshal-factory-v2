import type { RepoFullName } from "@factory/core";
import { z } from "zod";
import { GitHubError } from "./http";
import type { GrantCall } from "./merge";

export interface IssueRead {
  open: boolean;
  labels: string[];
  title: string;
  body: string;
}

const Issue = z.object({
  state: z.enum(["open", "closed"]),
  title: z.string(),
  body: z.string().nullish(),
  labels: z.array(z.object({ name: z.string() })),
});

export async function readIssue(call: GrantCall, repo: RepoFullName, number: number): Promise<IssueRead> {
  const issue = await call(repo, "issueRead", { method: "GET", path: `/issues/${number}` }, Issue);
  return { open: issue.state === "open", labels: issue.labels.map((l) => l.name), title: issue.title, body: issue.body ?? "" };
}

export const REPO_ROLES = ["admin", "maintain", "write", "triage", "read", "none"] as const;
export type RepoRole = (typeof REPO_ROLES)[number];

/** A custom repository role answers its own name in `role_name`; `permission` is then the base level it extends. */
const Permission = z.object({ permission: z.enum(["admin", "write", "read", "none"]), role_name: z.string() });

const isRepoRole = (name: string): name is RepoRole => (REPO_ROLES as readonly string[]).includes(name);

/** GitHub answers 404 for a login it does not know. */
export async function repoRole(call: GrantCall, repo: RepoFullName, login: string): Promise<RepoRole> {
  try {
    const answer = await call(repo, "issueRead", { method: "GET", path: `/collaborators/${encodeURIComponent(login)}/permission` }, Permission);
    return isRepoRole(answer.role_name) ? answer.role_name : answer.permission;
  } catch (error) {
    if (error instanceof GitHubError && error.status === 404) return "none";
    throw error;
  }
}

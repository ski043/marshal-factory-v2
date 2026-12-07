import type { RepoFullName } from "@factory/core";
import { z } from "zod";
import { GitHubError } from "./http";
import type { GrantCall } from "./merge";
import type { GitHubUser } from "./webhook";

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

const User = z.object({ id: z.number().int().positive(), login: z.string().min(1), type: z.string() });
const userOf = (u: z.infer<typeof User>): GitHubUser => ({ id: u.id, login: u.login, bot: u.type === "Bot" });

/** GitHub's largest page. A full page may have more behind it. */
export const ISSUE_PAGE = 100;

export interface FiledIssue {
  number: number;
  title: string;
  body: string;
  /** GitHub lists pull requests among issues. */
  isPr: boolean;
}

const Listed = z.array(z.object({ number: z.number().int().positive(), title: z.string(), body: z.string().nullish(), pull_request: z.object({}).loose().optional() }));

/** One page of the open issues carrying `label`; `complete` says the page held them all. */
export async function filedIssues(call: GrantCall, repo: RepoFullName, label: string): Promise<{ issues: FiledIssue[]; complete: boolean }> {
  const query = new URLSearchParams({ labels: label, state: "open", per_page: String(ISSUE_PAGE) });
  const listed = await call(repo, "issueRead", { method: "GET", path: `/issues?${query}` }, Listed);
  return { issues: listed.map((i) => ({ number: i.number, title: i.title, body: i.body ?? "", isPr: i.pull_request !== undefined })), complete: listed.length < ISSUE_PAGE };
}

export interface IssueComment {
  id: number;
  body: string;
  createdAt: string;
  updatedAt: string;
  author: GitHubUser & { association: string };
}

/** A deleted account's comment has no user. */
const Comment = z.object({ id: z.number().int().positive(), body: z.string().nullish(), created_at: z.string(), updated_at: z.string(), author_association: z.string(), user: User.nullable() });

const commentOf = (c: z.infer<typeof Comment>): IssueComment | null =>
  c.user ? { id: c.id, body: c.body ?? "", createdAt: c.created_at, updatedAt: c.updated_at, author: { ...userOf(c.user), association: c.author_association } } : null;

/** One page of the comments updated since `since`, oldest first. */
export async function issueCommentsSince(call: GrantCall, repo: RepoFullName, number: number, since: Date): Promise<IssueComment[]> {
  const query = new URLSearchParams({ since: since.toISOString(), per_page: String(ISSUE_PAGE) });
  const comments = await call(repo, "issueRead", { method: "GET", path: `/issues/${number}/comments?${query}` }, z.array(Comment));
  return comments.flatMap((c) => commentOf(c) ?? []);
}

export interface LabelTimeline {
  /** Who added the label last, and when. */
  labeled: { by: GitHubUser; at: string } | null;
  comments: IssueComment[];
}

const TimelineItem = z.object({ event: z.string().optional() }).loose();
const Labeled = z.object({ event: z.literal("labeled"), created_at: z.string(), actor: User.nullable(), label: z.object({ name: z.string() }) });
const Commented = Comment.extend({ event: z.literal("commented") });

/** The first page of an issue's timeline, oldest first: who added `label` last, and the comments around it. */
export async function labelTimeline(call: GrantCall, repo: RepoFullName, number: number, label: string): Promise<LabelTimeline> {
  const items = await call(repo, "issueRead", { method: "GET", path: `/issues/${number}/timeline?per_page=${ISSUE_PAGE}` }, z.array(TimelineItem));
  let labeled: LabelTimeline["labeled"] = null;
  const comments: IssueComment[] = [];
  for (const item of items) {
    const added = Labeled.safeParse(item);
    if (added.success && added.data.label.name === label && added.data.actor) labeled = { by: userOf(added.data.actor), at: added.data.created_at };
    const commented = Commented.safeParse(item);
    const comment = commented.success ? commentOf(commented.data) : null;
    if (comment) comments.push(comment);
  }
  return { labeled, comments };
}

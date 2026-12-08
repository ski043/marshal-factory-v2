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

const Labels = z.array(z.object({ name: z.string() }));

export async function addLabels(call: GrantCall, repo: RepoFullName, number: number, labels: string[]): Promise<void> {
  await call(repo, "issueWrite", { method: "POST", path: `/issues/${number}/labels`, body: { labels } }, Labels);
}

/** GitHub answers 404 for a label the issue does not carry, which is the state this asks for. */
export async function removeLabel(call: GrantCall, repo: RepoFullName, number: number, label: string): Promise<void> {
  try {
    await call(repo, "issueWrite", { method: "DELETE", path: `/issues/${number}/labels/${encodeURIComponent(label)}` }, Labels);
  } catch (error) {
    if (error instanceof GitHubError && error.status === 404) return;
    throw error;
  }
}

export interface LabelSpec {
  name: string;
  /** Six hex digits, no `#`. */
  color: string;
  description: string;
}

/** GitHub answers 422 `already_exists` for a name the repo has, which is the state this asks for. */
export async function createLabel(call: GrantCall, repo: RepoFullName, label: LabelSpec): Promise<void> {
  try {
    await call(repo, "issueWrite", { method: "POST", path: "/labels", body: label }, z.object({ name: z.string() }));
  } catch (error) {
    if (error instanceof GitHubError && error.status === 422 && error.message.includes("already_exists")) return;
    throw error;
  }
}

export async function setIssueState(call: GrantCall, repo: RepoFullName, number: number, state: "open" | "closed"): Promise<void> {
  const body = state === "closed" ? { state, state_reason: "completed" } : { state };
  await call(repo, "issueWrite", { method: "PATCH", path: `/issues/${number}`, body }, z.object({ state: z.enum(["open", "closed"]) }));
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

/** Pages read, and whether the reads reached the end of the list. */
export interface Paged<T> {
  items: T[];
  pages: number;
  complete: boolean;
}

async function pagesOf<T>(read: (page: number) => Promise<T[]>, maxPages: number): Promise<Paged<T>> {
  const items: T[] = [];
  for (let page = 1; page <= maxPages; page++) {
    const got = await read(page);
    items.push(...got);
    if (got.length < ISSUE_PAGE) return { items, pages: page, complete: true };
  }
  return { items, pages: maxPages, complete: maxPages === 0 };
}

/** The comments updated since `since`, oldest first, read for at most `maxPages` pages. */
export async function issueCommentsSince(call: GrantCall, repo: RepoFullName, number: number, since: Date, maxPages: number): Promise<Paged<IssueComment>> {
  const read = async (page: number) => {
    const query = new URLSearchParams({ since: since.toISOString(), per_page: String(ISSUE_PAGE), page: String(page) });
    const comments = await call(repo, "issueRead", { method: "GET", path: `/issues/${number}/comments?${query}` }, z.array(Comment));
    return comments.flatMap((c) => commentOf(c) ?? []);
  };
  return pagesOf(read, maxPages);
}

export interface LabelTimeline {
  /** Who added the label last, and when. Null when the timeline was not read to its end, since a later label may follow. */
  labeled: { by: GitHubUser; at: string } | null;
  comments: IssueComment[];
  pages: number;
}

const TimelineItem = z.object({ event: z.string().optional() }).loose();
const Labeled = z.object({ event: z.literal("labeled"), created_at: z.string(), actor: User.nullable(), label: z.object({ name: z.string() }) });
const Commented = Comment.extend({ event: z.literal("commented") });

/** An issue's timeline, oldest first, read for at most `maxPages` pages: who added `label` last, and the comments around it. */
export async function labelTimeline(call: GrantCall, repo: RepoFullName, number: number, label: string, maxPages: number): Promise<LabelTimeline> {
  const read = (page: number) => call(repo, "issueRead", { method: "GET", path: `/issues/${number}/timeline?per_page=${ISSUE_PAGE}&page=${page}` }, z.array(TimelineItem));
  const { items, pages, complete } = await pagesOf(read, maxPages);
  let labeled: LabelTimeline["labeled"] = null;
  const comments: IssueComment[] = [];
  for (const item of items) {
    const added = Labeled.safeParse(item);
    if (added.success && added.data.label.name === label && added.data.actor) labeled = { by: userOf(added.data.actor), at: added.data.created_at };
    const commented = Commented.safeParse(item);
    const comment = commented.success ? commentOf(commented.data) : null;
    if (comment) comments.push(comment);
  }
  return { labeled: complete ? labeled : null, comments, pages };
}

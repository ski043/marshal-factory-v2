import { RepoFullName } from "@factory/core";
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { GitSha } from "./http";

export const WEBHOOK_MAX_BYTES = 10 * 1024 * 1024;

const SIGNATURE = /^sha256=[0-9a-f]{64}$/;

export function verifySignature(secret: string, body: Uint8Array, header: string | null): boolean {
  if (!header || !SIGNATURE.test(header)) return false;
  const expected = createHmac("sha256", secret).update(body).digest();
  return timingSafeEqual(Buffer.from(header.slice("sha256=".length), "hex"), expected);
}

export type GitHubEvent = "check_run" | "check_suite" | "status" | "pull_request" | "pull_request_review" | "push" | "issues" | "issue_comment" | "installation" | "installation_repositories" | "other";

export interface HintTargets {
  shas: string[];
  prNumbers: number[];
  branches: string[];
  /** A push to the default branch can change every open PR's mergeability. */
  everyPrJob: boolean;
}

export interface Delivery {
  id: string;
  event: GitHubEvent;
  name: string;
  repo: RepoFullName | null;
  reviewState: string | null;
  targets: HintTargets | null;
  issue: IssueDelivery | null;
  /** Repos the App can no longer reach: removed from its installation, or the installation deleted or suspended. */
  lostRepos: RepoFullName[];
  mainPush: MainPush | null;
}

/** A push to main. */
export interface MainPush {
  after: string;
  /** Every path the pushed commits added, changed or removed; null when GitHub did not list them all, as for a force push. */
  touched: string[] | null;
}

export interface GitHubUser {
  id: number;
  login: string;
  bot: boolean;
}

/** An issue or its conversation changed. `isPr`: GitHub sends pull request conversations as issue events too. */
export type IssueDelivery =
  | { kind: "label"; added: boolean; label: string; repo: RepoFullName; number: number; title: string; body: string; isPr: boolean; sender: GitHubUser }
  | { kind: "closed"; repo: RepoFullName; number: number; labels: string[]; isPr: boolean; sender: GitHubUser }
  | { kind: "comment"; repo: RepoFullName; number: number; isPr: boolean; commentId: number; body: string; createdAt: string; author: GitHubUser & { association: string } };

const Repository = z.object({ full_name: RepoFullName, default_branch: z.string() });
const Head = z.object({ sha: GitSha });
const PULL_ACTIONS = ["closed", "reopened", "synchronize", "edited", "ready_for_review", "converted_to_draft"];
const REVIEW_ACTIONS = ["submitted", "dismissed"];

/** Empty for a fork's PR, so the head sha maps too; a number still reaches a PR whose head moved past the projected one. */
const Check = z.object({ head_sha: GitSha, pull_requests: z.array(z.object({ number: z.number().int().positive() })).default([]) });

const PAYLOADS = {
  check_run: z.object({ action: z.string(), check_run: Check }),
  check_suite: z.object({ action: z.string(), check_suite: Check }),
  status: z.object({ sha: GitSha }),
  pull_request: z.object({ action: z.string(), number: z.number().int().positive(), pull_request: z.object({ head: z.object({ ref: z.string() }) }) }),
  pull_request_review: z.object({ action: z.string(), pull_request: z.object({ number: z.number().int().positive(), head: Head }), review: z.object({ state: z.string() }) }),
  push: z.object({
    ref: z.string(),
    after: GitSha,
    forced: z.boolean().default(false),
    commits: z.array(z.object({ added: z.array(z.string()).default([]), modified: z.array(z.string()).default([]), removed: z.array(z.string()).default([]) })).optional(),
  }),
} as const;
type Known = keyof typeof PAYLOADS;

const RepoRef = z.object({ full_name: RepoFullName });
/** GitHub sends both to every App without a subscription, and neither carries a `repository`. */
const ACCESS_PAYLOADS = {
  installation_repositories: z.object({ action: z.string(), repositories_removed: z.array(RepoRef) }),
  installation: z.object({ action: z.string(), repositories: z.array(RepoRef).optional() }),
} as const;
const INSTALLATION_LOSSES = ["deleted", "suspend"];

function lostReposOf(event: keyof typeof ACCESS_PAYLOADS, payload: Record<string, unknown>): RepoFullName[] {
  if (event === "installation_repositories") {
    const p = ACCESS_PAYLOADS.installation_repositories.parse(payload);
    return p.action === "removed" ? p.repositories_removed.map((repo) => repo.full_name) : [];
  }
  const p = ACCESS_PAYLOADS.installation.parse(payload);
  return INSTALLATION_LOSSES.includes(p.action) ? (p.repositories ?? []).map((repo) => repo.full_name) : [];
}

const isAccessEvent = (event: string): event is keyof typeof ACCESS_PAYLOADS => Object.hasOwn(ACCESS_PAYLOADS, event);

const User = z.object({ id: z.number().int().positive(), login: z.string().min(1), type: z.string() });
const Issue = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  body: z.string().nullish(),
  labels: z.array(z.object({ name: z.string() })).default([]),
  pull_request: z.unknown().optional(),
});
const ISSUE_PAYLOADS = {
  issues: z.object({ action: z.string(), issue: Issue, label: z.object({ name: z.string() }).optional(), sender: User }),
  issue_comment: z.object({
    action: z.string(),
    issue: Issue,
    comment: z.object({ id: z.number().int().positive(), body: z.string().nullish(), created_at: z.string(), author_association: z.string(), user: User.nullable() }),
  }),
} as const;
type IssueEvent = keyof typeof ISSUE_PAYLOADS;

const userOf = (u: z.infer<typeof User>): GitHubUser => ({ id: u.id, login: u.login, bot: u.type === "Bot" });

function issueOf(event: IssueEvent, payload: Record<string, unknown>, repo: RepoFullName): IssueDelivery | null {
  if (event === "issue_comment") {
    if (payload.action !== "created") return null;
    const { issue, comment } = ISSUE_PAYLOADS.issue_comment.parse(payload);
    // A deleted account's comments arrive with a null user, and nobody can be verified to answer as them.
    if (!comment.user) return null;
    const author = { ...userOf(comment.user), association: comment.author_association };
    return { kind: "comment", repo, number: issue.number, isPr: issue.pull_request !== undefined, commentId: comment.id, body: comment.body ?? "", createdAt: comment.created_at, author };
  }
  const { action, issue, label, sender } = ISSUE_PAYLOADS.issues.parse(payload);
  const isPr = issue.pull_request !== undefined;
  if ((action === "labeled" || action === "unlabeled") && label) {
    return { kind: "label", added: action === "labeled", label: label.name, repo, number: issue.number, title: issue.title, body: issue.body ?? "", isPr, sender: userOf(sender) };
  }
  if (action === "closed") return { kind: "closed", repo, number: issue.number, labels: issue.labels.map((l) => l.name), isPr, sender: userOf(sender) };
  return null;
}

const none: HintTargets = { shas: [], prNumbers: [], branches: [], everyPrJob: false };

function targetsOf(event: Known, payload: Record<string, unknown>, repo: z.infer<typeof Repository>): { targets: HintTargets | null; reviewState: string | null } {
  switch (event) {
    case "check_run":
    case "check_suite": {
      const p = PAYLOADS[event].parse(payload);
      const check = "check_run" in p ? p.check_run : p.check_suite;
      return { targets: p.action === "completed" ? { ...none, shas: [check.head_sha], prNumbers: check.pull_requests.map((pr) => pr.number) } : null, reviewState: null };
    }
    case "status":
      return { targets: { ...none, shas: [PAYLOADS.status.parse(payload).sha] }, reviewState: null };
    case "pull_request": {
      const p = PAYLOADS.pull_request.parse(payload);
      return { targets: PULL_ACTIONS.includes(p.action) ? { ...none, prNumbers: [p.number], branches: [p.pull_request.head.ref] } : null, reviewState: null };
    }
    case "pull_request_review": {
      const p = PAYLOADS.pull_request_review.parse(payload);
      return { targets: REVIEW_ACTIONS.includes(p.action) ? { ...none, prNumbers: [p.pull_request.number] } : null, reviewState: p.review.state };
    }
    case "push": {
      const p = PAYLOADS.push.parse(payload);
      return { targets: p.ref === `refs/heads/${repo.default_branch}` ? { ...none, everyPrJob: true } : null, reviewState: null };
    }
  }
}

/** GitHub lists at most this many commits in a push payload. */
const PUSH_COMMITS_MAX = 2048;

/** V2 works on main only, whatever branch the repo calls its default. */
function mainPushOf(payload: Record<string, unknown>): MainPush | null {
  const p = PAYLOADS.push.parse(payload);
  if (p.ref !== "refs/heads/main") return null;
  // A force push or a branch moved back lists only new commits, or none, so the files it changed are unknown.
  const listed = !p.forced && p.commits && p.commits.length > 0 && p.commits.length < PUSH_COMMITS_MAX ? p.commits : null;
  return { after: p.after, touched: listed ? [...new Set(listed.flatMap((c) => [...c.added, ...c.modified, ...c.removed]))].sort() : null };
}

const isKnown = (event: string): event is Known => Object.hasOwn(PAYLOADS, event);
const isIssueEvent = (event: string): event is IssueEvent => Object.hasOwn(ISSUE_PAYLOADS, event);

export function parseDelivery(headers: Headers, body: Uint8Array, secret: string): { kind: "ok"; delivery: Delivery } | { kind: "refused"; status: 400 | 401 } {
  if (!verifySignature(secret, body, headers.get("x-hub-signature-256"))) return { kind: "refused", status: 401 };
  const id = headers.get("x-github-delivery");
  const header = headers.get("x-github-event");
  if (!id || !header) return { kind: "refused", status: 400 };
  let payload: Record<string, unknown>;
  try {
    payload = z.record(z.string(), z.unknown()).parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)));
  } catch {
    return { kind: "refused", status: 400 };
  }
  const action = typeof payload.action === "string" ? payload.action : null;
  const name = action ? `${header}.${action}` : header;
  const repository = Repository.safeParse(payload.repository);
  try {
    if (isAccessEvent(header)) return { kind: "ok", delivery: { id, event: header, name, repo: null, reviewState: null, targets: null, issue: null, lostRepos: lostReposOf(header, payload), mainPush: null } };
    if (!repository.success || !(isKnown(header) || isIssueEvent(header))) {
      return { kind: "ok", delivery: { id, event: "other", name, repo: repository.success ? repository.data.full_name : null, reviewState: null, targets: null, issue: null, lostRepos: [], mainPush: null } };
    }
    const repo = repository.data.full_name;
    if (isIssueEvent(header)) return { kind: "ok", delivery: { id, event: header, name, repo, reviewState: null, targets: null, issue: issueOf(header, payload, repo), lostRepos: [], mainPush: null } };
    const { targets, reviewState } = targetsOf(header, payload, repository.data);
    const mainPush = header === "push" ? mainPushOf(payload) : null;
    return { kind: "ok", delivery: { id, event: header, name, repo, reviewState, targets, issue: null, lostRepos: [], mainPush } };
  } catch (error) {
    if (error instanceof z.ZodError) return { kind: "refused", status: 400 };
    throw error;
  }
}

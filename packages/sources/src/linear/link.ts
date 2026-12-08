import { type Actor, jobIdOf, linearActor, type RefOf, type RepoFullName, type SourceNote } from "@factory/core";
import { listRepos, principalOfExternal, type Queryable } from "@factory/db";
import { neutralize } from "@factory/github";
import { type SourceEvent, taskOf, type UserOf } from "../events";
import { byKey, POLL, type PollBudget, rotated } from "../github-link";
import { INGEST_REFUSALS, type IngestRefusal, refusalMarker } from "../ingest";
import { defineLink, type PollTargets, type Posted, type ScanOptions, type SourceLink, type SourceThread } from "../link";
import { CLOSED_STATE_TYPES, hasFactoryLabel, LINEAR_FACTORY_LABEL } from "./adapter";
import type { LinearClient, LinearIssue, LinearPerson } from "./client";
import { LinearError } from "./client";
import { isFactoryCommentId, linearCommentId } from "./comment-id";

/** The label group whose child names the repository an issue runs in. */
export const REPOSITORY_GROUP = "Repository";

export interface LinearLinkConfig {
  defaultRepo: RepoFullName | null;
  organizationId: string;
}

type LinearRef = RefOf<"linear">;

const REFUSALS: Readonly<Record<IngestRefusal, string>> = {
  repo_unavailable: "The factory does not work on the repository this issue names. Ask the factory's owner to add and enable it, then remove and add the `factory` label again.",
  not_permitted: "Only members of this Linear workspace can file an issue with the factory. Guests and apps cannot.",
  no_repo: `The factory could not tell which repository this issue belongs to. Add one label from the \`${REPOSITORY_GROUP}\` group, or ask the factory's owner to set a default repository, then remove and add the \`factory\` label again.`,
};

const quoted = (text: string) => neutralize(text).split("\n").map((line) => `> ${line}`).join("\n");

/** Null when the note writes no comment. */
function noteBody(note: SourceNote, jobUrl: string | null): string | null {
  switch (note.kind) {
    case "claimed":
      return [
        `**Marshal Factory** is working on this issue.${jobUrl ? ` Follow the job at ${jobUrl}.` : ""}`,
        "It comments here when it has a question or if the job fails. Remove the `factory` label or cancel the issue to stop it.",
      ].join("\n\n");
    case "question": {
      const options = note.options.map((option, i) => `${i + 1}. ${neutralize(option)}`);
      const ask = options.length > 0 ? "Answer with a comment on this issue: an option number, or your answer in your own words." : "Answer with a comment on this issue.";
      return ["**Marshal Factory** has a question:", quoted(note.text), ...(options.length > 0 ? [options.join("\n")] : []), ask].join("\n\n");
    }
    case "failed":
      return `**Marshal Factory** could not finish this issue because ${note.text}.${jobUrl ? ` The owner can retry it from the dashboard at ${jobUrl}.` : ""}`;
    case "stage":
      return null;
  }
}

const userOf = (person: LinearPerson): UserOf<"linear"> => ({ source: "linear", id: person.id, name: person.name.trim().slice(0, 100) || "Linear user" });

const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

const CLOSED_THREAD: SourceThread = { open: false, filed: false, fileable: false, title: "", body: "", repo: null };

export function linearLink(client: LinearClient, db: Queryable, config: LinearLinkConfig, budget: PollBudget = POLL): SourceLink<"linear"> {
  /** A label in the Repository group names the repo, by full name or by name; with none, the default repo. A label that names no registered repo, or two, routes nowhere. */
  async function routeOf(issue: LinearIssue): Promise<RepoFullName | null> {
    const named = issue.labels.filter((l) => l.group !== null && sameName(l.group, REPOSITORY_GROUP)).map((l) => l.name);
    if (named.length === 0) return config.defaultRepo;
    const repos = (await listRepos(db)).map((r) => r.fullName);
    const matches = new Set(named.flatMap((name) => repos.filter((repo) => sameName(repo, name) || sameName(repo.slice(repo.indexOf("/") + 1), name))));
    return matches.size === 1 ? [...matches][0]! : null;
  }

  async function post(ref: LinearRef, marker: string, body: string): Promise<Posted> {
    const id = linearCommentId(marker);
    try {
      await client.createComment({ id, issueId: ref.issue, body });
      return { commentId: id, action: "created" };
    } catch (error) {
      if (!(error instanceof LinearError && error.kind === "conflict")) throw error;
      await client.updateComment(id, body);
      return { commentId: id, action: "edited" };
    }
  }

  return defineLink("linear", {
    async verify(user, _ref, act): Promise<Actor | null> {
      const principal = await principalOfExternal(db, "linear", user.id, config.organizationId);
      if (principal) return { actor: principal.actor, role: principal.role };
      // Linear already let this person change the issue; a stop needs nothing more.
      if (act === "stop") return { actor: linearActor(user.id, user.name), role: "member" };
      const person = await client.user(user.id);
      return person?.active && !person.guest && !person.app ? { actor: linearActor(person.id, person.name), role: "member" } : null;
    },
    async current(ref) {
      const issue = await client.issue(ref.issue);
      if (!issue) return CLOSED_THREAD;
      const open = !issue.archived && !CLOSED_STATE_TYPES.has(issue.stateType);
      const filed = hasFactoryLabel(issue.labels);
      return { open, filed, fileable: open && filed && issue.stateType === "unstarted", title: issue.title, body: issue.body, repo: await routeOf(issue) };
    },
    post: (ref, marker, body) => post(ref, marker, body),
    async note(ref, marker, note, { jobUrl }) {
      const body = noteBody(note, jobUrl);
      return body === null ? null : post(ref, marker, body);
    },
    refusal: (reason) => REFUSALS[reason],
    scan: (targets, options) => scanIssues(client, targets, options, budget),
  });
}

/**
 * Stateless like the GitHub scan: every event derives from Linear's current state and the factory's rows, and `ingest`
 * dedupes each one against what a webhook already applied.
 */
async function* scanIssues(client: LinearClient, targets: PollTargets<LinearRef>, { tick, log }: ScanOptions, budget: PollBudget): AsyncGenerator<SourceEvent> {
  let gets = 0;
  let limit = budget.maxGets;
  const unread = { ready: 0, questions: 0, stops: 0, labelers: 0 };
  const room = () => Math.max(0, Math.min(limit, budget.maxGets) - gets);
  const phase = (phasesLeft: number) => {
    limit = gets + Math.ceil((budget.maxGets - gets) / phasesLeft);
  };
  const spend = (what: keyof typeof unread) => {
    if (room() < 1) {
      unread[what]++;
      return false;
    }
    gets++;
    return true;
  };
  const tried = async <T>(fields: Record<string, unknown>, read: () => Promise<T>): Promise<T | null> => {
    try {
      return await read();
    } catch (error) {
      log("poll read failed", { source: "linear", ...fields, error: error instanceof Error ? error.message : String(error) });
      return null;
    }
  };

  phase(4);
  const fresh: LinearIssue[] = [];
  let cursor: string | null = null;
  do {
    if (!spend("ready")) break;
    const after: string | null = cursor;
    const page: { issues: LinearIssue[]; next: string | null } | null = await tried({ page: after }, () => client.readyIssues(LINEAR_FACTORY_LABEL, after));
    if (!page) break;
    fresh.push(...page.issues.filter((i) => !targets.known.has(jobIdOf({ source: "linear", issue: i.id }))));
    cursor = page.next;
  } while (cursor);

  const open = [...targets.open].sort(byKey((o) => o.job));
  // Answers first: a person is waiting on each one.
  phase(3);
  for (const { ref, askedAt } of rotated(open.filter((o) => o.askedAt), tick)) {
    if (!askedAt || !spend("questions")) continue;
    const comments = await tried({ issue: ref.issue }, () => client.commentsSince(ref.issue, askedAt));
    for (const c of comments ?? []) {
      if (!c.author || isFactoryCommentId(c.id)) continue;
      yield { kind: "answer", ref, replyId: c.id, body: c.body, at: c.createdAt, by: userOf(c.author) };
    }
  }

  phase(2);
  const ids = rotated(open, tick).map((o) => o.ref);
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    if (!spend("stops")) continue;
    const found = await tried({ issues: chunk.length }, () => client.issues(chunk.map((r) => r.issue)));
    if (!found) continue;
    for (const ref of chunk) {
      const issue = found.get(ref.issue);
      if (!issue || issue.archived || CLOSED_STATE_TYPES.has(issue.stateType)) yield { kind: "stop", ref, why: "closed", by: null };
      else if (!hasFactoryLabel(issue.labels)) yield { kind: "stop", ref, why: "unfiled", by: null };
    }
  }

  phase(1);
  let claims = 0;
  for (const issue of rotated(fresh.sort(byKey((i) => i.id)), tick)) {
    const ref: LinearRef = { source: "linear", issue: issue.id };
    const label = issue.labels.find((l) => sameName(l.name, LINEAR_FACTORY_LABEL));
    if (!label) continue;
    if (claims >= budget.maxNewClaims || !spend("labelers")) continue;
    const refusals = INGEST_REFUSALS.map((reason) => linearCommentId(refusalMarker(reason, ref)));
    const labeling = await tried({ issue: issue.id }, () => client.labeling(issue.id, label.id, refusals));
    // Unknown when the history does not show who added the label: only the webhook files it.
    if (!labeling?.labeled) continue;
    const labeledAt = Date.parse(labeling.labeled.at);
    // A refusal answers this labeling already; only a new label asks again.
    if (labeling.comments.some((c) => Date.parse(c.updatedAt) >= labeledAt)) continue;
    claims++;
    yield { kind: "file", ref, repo: null, task: taskOf(issue.title, issue.body), by: userOf(labeling.labeled.by) };
  }
  if (Object.values(unread).some((n) => n > 0)) log("poll cut short by its budget", { source: "linear", tick, gets, unread });
}

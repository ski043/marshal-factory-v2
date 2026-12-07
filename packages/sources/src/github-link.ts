import { type Actor, githubActor, jobIdOf, type RepoFullName, type SourceRef } from "@factory/core";
import { principalOfGitHubUser, type Queryable } from "@factory/db";
import type { FiledIssue, PrReader, RepoRole } from "@factory/github";
import type { SourceEvent } from "./events";
import { FACTORY_LABEL, githubIssues } from "./github-issues";
import { INGEST_REFUSALS, refusalMarker } from "./ingest";
import type { PollTargets, ScanOptions, SourceLink } from "./link";

export type IssueClient = Pick<PrReader, "issue" | "repoRole" | "upsertIssueComment" | "filedIssues" | "labelTimeline" | "issueCommentsSince">;

/** A filed job pushes code to the repo and may merge, so triage, which can label, is not enough to file or answer. */
const WRITERS: ReadonlySet<RepoRole> = new Set(["write", "maintain", "admin"]);

const markerOf = (marker: string) => `<!-- factory:${marker} -->`;

/** One scan reads at most `maxGets` pages and files at most `maxNewClaims` issues. */
export const POLL = { maxGets: 60, maxNewClaims: 10 } as const;
export type PollBudget = { readonly maxGets: number; readonly maxNewClaims: number };

export function githubLink(client: IssueClient, db: Queryable, budget: PollBudget = POLL): SourceLink<"github"> {
  return {
    source: "github",
    async verify(user, ref, act) {
      const principal = await principalOfGitHubUser(db, user.id);
      const actor: Actor = principal ? { actor: principal.actor, role: principal.role } : { actor: githubActor(user.id, user.login), role: "member" };
      // GitHub already asked for triage to remove a label, and for triage or authorship to close.
      if (act === "stop") return actor;
      return WRITERS.has(await client.repoRole(ref.repo, user.login)) ? actor : null;
    },
    async current(ref) {
      const issue = await client.issue(ref.repo, ref.number);
      return { open: issue.open, filed: issue.labels.includes(FACTORY_LABEL), title: issue.title, body: issue.body };
    },
    post: (ref, marker, body, since) => client.upsertIssueComment(ref.repo, ref.number, markerOf(marker), `${body}\n\n${markerOf(marker)}`, since),
    scan: (targets, options) => scanIssues(client, targets, options, budget),
  };
}

/** Starts one row further along each tick, so reads cut short by the budget reach every row within as many ticks as there are rows. */
function rotated<T>(rows: readonly T[], tick: number): T[] {
  const start = rows.length === 0 ? 0 : tick % rows.length;
  return [...rows.slice(start), ...rows.slice(0, start)];
}

const byKey = <T>(key: (row: T) => string) => (a: T, b: T) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);

/**
 * Stateless: it derives every event from GitHub's current state and the factory's rows, and `ingest` dedupes each one
 * against what a webhook already applied. Events are built with `githubIssues.parse`, so they pass the webhook's filters.
 */
async function* scanIssues(client: IssueClient, targets: PollTargets, { tick, log }: ScanOptions, budget: PollBudget): AsyncGenerator<SourceEvent> {
  let gets = 0;
  let limit = budget.maxGets;
  const unread = { repos: 0, stops: 0, labelers: 0, questions: 0 };
  const room = () => Math.max(0, Math.min(limit, budget.maxGets) - gets);
  /** Each later phase gets an even share of what is left, and a phase's unused share rolls on, so a standing cost in one phase cannot starve the next. */
  const phase = (phasesLeft: number) => {
    limit = gets + Math.ceil((budget.maxGets - gets) / phasesLeft);
  };
  const spend = (what: keyof typeof unread, pages = 1) => {
    if (room() < pages) {
      unread[what]++;
      return false;
    }
    gets += pages;
    return true;
  };
  const tried = async <T>(fields: Record<string, unknown>, read: () => Promise<T>): Promise<T | null> => {
    try {
      return await read();
    } catch (error) {
      log("poll read failed", { ...fields, error: error instanceof Error ? error.message : String(error) });
      return null;
    }
  };

  const lists = new Map<RepoFullName, { numbers: ReadonlySet<number>; complete: boolean }>();
  const fresh: { ref: SourceRef; issue: FiledIssue }[] = [];
  for (const repo of rotated([...targets.repos].sort(), tick)) {
    if (!spend("repos")) continue;
    const listed = await tried({ repo }, () => client.filedIssues(repo, FACTORY_LABEL));
    if (!listed) continue;
    const issues = listed.issues.filter((i) => !i.isPr);
    lists.set(repo, { numbers: new Set(issues.map((i) => i.number)), complete: listed.complete });
    for (const issue of issues) {
      const ref = { source: "github", repo, number: issue.number } as const;
      if (!targets.known.has(jobIdOf(ref))) fresh.push({ ref, issue });
    }
  }
  const open = [...targets.open].sort(byKey((o) => o.job));

  // Answers first: a person is waiting on each one.
  phase(3);
  for (const { ref, askedAt } of rotated(open.filter((o) => o.askedAt), tick)) {
    if (!askedAt) continue;
    const maxPages = room();
    if (maxPages === 0) {
      unread.questions++;
      continue;
    }
    const read = await tried({ repo: ref.repo, number: ref.number }, () => client.issueCommentsSince(ref.repo, ref.number, askedAt, maxPages));
    gets += read?.pages ?? 1;
    for (const c of read?.items ?? []) {
      const event = githubIssues.parse({ kind: "comment", repo: ref.repo, number: ref.number, isPr: false, commentId: c.id, body: c.body, createdAt: c.createdAt, author: c.author });
      if (event.kind === "answer") yield event;
    }
  }

  phase(2);
  for (const { ref } of rotated(open, tick)) {
    const list = lists.get(ref.repo);
    if (!list || list.numbers.has(ref.number)) continue;
    // Past a full page the issue may still be filed; ingest reads it before it stops anything, so that read is charged here.
    if (!list.complete && !spend("stops")) continue;
    yield { kind: "stop", ref, why: "unfiled", by: null };
  }

  phase(1);
  let claims = 0;
  for (const { ref, issue } of rotated(fresh.sort(byKey((f) => jobIdOf(f.ref))), tick)) {
    const maxPages = room();
    if (claims >= budget.maxNewClaims || maxPages === 0) {
      unread.labelers++;
      continue;
    }
    const timeline = await tried({ repo: ref.repo, number: ref.number }, () => client.labelTimeline(ref.repo, ref.number, FACTORY_LABEL, maxPages));
    gets += timeline?.pages ?? 1;
    // Null when the timeline outran the budget: a later label may name someone else, so only the webhook files it.
    if (!timeline?.labeled) continue;
    const labeledAt = Date.parse(timeline.labeled.at);
    // A refusal answers this labeling already; only a new label asks again.
    const refusals = INGEST_REFUSALS.map((reason) => markerOf(refusalMarker(reason, ref)));
    if (timeline.comments.some((c) => c.author.bot && refusals.some((m) => c.body.includes(m)) && Date.parse(c.updatedAt) >= labeledAt)) continue;
    const event = githubIssues.parse({ kind: "label", added: true, label: FACTORY_LABEL, repo: ref.repo, number: ref.number, title: issue.title, body: issue.body, isPr: false, sender: timeline.labeled.by });
    if (event.kind !== "file") continue;
    claims++;
    yield event;
  }

  if (Object.values(unread).some((n) => n > 0)) log("poll cut short by its budget", { tick, gets, unread });
}

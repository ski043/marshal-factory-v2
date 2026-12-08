import { type Actor, type GithubRef, githubActor, jobIdOf, type RepoFullName, type SourceNote } from "@factory/core";
import { principalOfGitHubUser, type Queryable } from "@factory/db";
import { type FiledIssue, neutralize, type PrReader, type RepoRole } from "@factory/github";
import type { SourceEvent } from "./events";
import { FACTORY_LABEL, githubIssues } from "./github-issues";
import { INGEST_REFUSALS, type IngestRefusal, refusalMarker } from "./ingest";
import { defineLink, type PollTargets, type ScanOptions, type SourceLink } from "./link";
import { byKey, POLL, type PollBudget, pollMeter, rotated } from "./poll";

export type IssueClient = Pick<PrReader, "issue" | "repoRole" | "upsertIssueComment" | "filedIssues" | "labelTimeline" | "issueCommentsSince">;

/** A filed job pushes code to the repo and may merge, so triage, which can label, is not enough to file or answer. */
const WRITERS: ReadonlySet<RepoRole> = new Set(["write", "maintain", "admin"]);

const markerOf = (marker: string) => `<!-- factory:${marker} -->`;

const REFUSALS: Readonly<Record<IngestRefusal, (ref: GithubRef) => string>> = {
  repo_unavailable: (ref) => `The factory does not work on ${ref.repo}. Ask the factory's owner to add and enable the repository, then add the label again.`,
  not_permitted: (ref) => `Only people with write access to ${ref.repo} can file an issue with the factory.`,
  no_repo: (ref) => `The factory could not tell which repository ${ref.repo}#${ref.number} belongs to.`,
};

const quoted = (text: string) => neutralize(text).split("\n").map((line) => `> ${line}`).join("\n");

function noteBody(note: SourceNote, jobUrl: string | null): string {
  switch (note.kind) {
    case "claimed":
      return [
        `**Marshal Factory** is working on this issue.${jobUrl ? ` Follow the job at ${jobUrl}.` : ""}`,
        "It comments here when it has a question or if the job fails. Remove the `factory` label or close the issue to stop it.",
      ].join("\n\n");
    case "question": {
      const options = note.options.map((option, i) => `${i + 1}. ${neutralize(option)}`);
      const ask = options.length > 0 ? "Reply with an option number, or write your answer." : "Reply with your answer.";
      return ["**Marshal Factory** has a question:", quoted(note.text), ...(options.length > 0 ? [options.join("\n")] : []), ask].join("\n\n");
    }
    case "failed":
      return `**Marshal Factory** could not finish this issue because ${note.text}.${jobUrl ? ` The owner can retry it at ${jobUrl}.` : ""}`;
    case "stage":
      throw new Error("a GitHub issue takes no stage notes: its pull request shows each stage");
  }
}

export function githubLink(client: IssueClient, db: Queryable, budget: PollBudget = POLL): SourceLink<"github"> {
  const post = (ref: GithubRef, marker: string, body: string, since?: Date | null) => client.upsertIssueComment(ref.repo, ref.number, markerOf(marker), `${body}\n\n${markerOf(marker)}`, since);
  return defineLink("github", {
    async verify(user, ref, act) {
      const principal = await principalOfGitHubUser(db, user.id);
      const actor: Actor = principal ? { actor: principal.actor, role: principal.role } : { actor: githubActor(user.id, user.login), role: "member" };
      // GitHub already asked for triage to remove a label, and for triage or authorship to close.
      if (act === "stop") return actor;
      return WRITERS.has(await client.repoRole(ref.repo, user.login)) ? actor : null;
    },
    async current(ref) {
      const issue = await client.issue(ref.repo, ref.number);
      const filed = issue.labels.includes(FACTORY_LABEL);
      return { open: issue.open, filed, fileable: issue.open && filed, title: issue.title, body: issue.body, repo: ref.repo };
    },
    post,
    note: (ref, marker, note, { jobUrl, since }) => post(ref, marker, noteBody(note, jobUrl), since),
    refusal: (reason, ref) => REFUSALS[reason](ref),
    scan: (targets, options) => scanIssues(client, targets, options, budget),
  });
}

/**
 * Stateless: it derives every event from GitHub's current state and the factory's rows, and `ingest` dedupes each one
 * against what a webhook already applied. Events are built with `githubIssues.parse`, so they pass the webhook's filters.
 */
async function* scanIssues(client: IssueClient, targets: PollTargets<GithubRef>, { tick, log }: ScanOptions, budget: PollBudget): AsyncGenerator<SourceEvent> {
  const meter = pollMeter("github", budget, ["repos", "stops", "labelers", "questions"], { tick, log });

  const lists = new Map<RepoFullName, { numbers: ReadonlySet<number>; complete: boolean }>();
  const fresh: { ref: GithubRef; issue: FiledIssue }[] = [];
  for (const repo of rotated([...targets.repos].sort(), tick)) {
    if (!meter.spend("repos")) continue;
    const listed = await meter.tried({ repo }, () => client.filedIssues(repo, FACTORY_LABEL));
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
  meter.phase(3);
  for (const { ref, askedAt } of rotated(open.filter((o) => o.askedAt), tick)) {
    if (!askedAt) continue;
    const maxPages = meter.room();
    if (maxPages === 0) {
      meter.unread("questions");
      continue;
    }
    const read = await meter.tried({ repo: ref.repo, number: ref.number }, () => client.issueCommentsSince(ref.repo, ref.number, askedAt, maxPages));
    meter.charge(read?.pages ?? 1);
    for (const c of read?.items ?? []) {
      const event = githubIssues.parse({ kind: "comment", repo: ref.repo, number: ref.number, isPr: false, commentId: c.id, body: c.body, createdAt: c.createdAt, author: c.author });
      if (event.kind === "answer") yield event;
    }
  }

  meter.phase(2);
  for (const { ref } of rotated(open, tick)) {
    const list = lists.get(ref.repo);
    if (!list || list.numbers.has(ref.number)) continue;
    // Past a full page the issue may still be filed; ingest reads it before it stops anything, so that read is charged here.
    if (!list.complete && !meter.spend("stops")) continue;
    yield { kind: "stop", ref, why: "unfiled", by: null };
  }

  meter.phase(1);
  let claims = 0;
  for (const { ref, issue } of rotated(fresh.sort(byKey((f) => jobIdOf(f.ref))), tick)) {
    const maxPages = meter.room();
    if (claims >= budget.maxNewClaims || maxPages === 0) {
      meter.unread("labelers");
      continue;
    }
    const timeline = await meter.tried({ repo: ref.repo, number: ref.number }, () => client.labelTimeline(ref.repo, ref.number, FACTORY_LABEL, maxPages));
    meter.charge(timeline?.pages ?? 1);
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

  meter.report();
}

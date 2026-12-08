import { type Actor, jobIdOf, linearActor, type NoteStage, type RefOf, type RepoFullName, type SourceNote, type Stage } from "@factory/core";
import { listRepos, principalOfExternal, type Queryable } from "@factory/db";
import { neutralize } from "@factory/github";
import { type SourceEvent, taskOf, type UserOf } from "../events";
import { INGEST_REFUSALS, type IngestRefusal, refusalMarker } from "../ingest";
import { defineLink, type PollTargets, type Posted, type ScanOptions, type SourceLink, type SourceThread } from "../link";
import { byKey, POLL, type PollBudget, type PollMeter, pollMeter, rotated } from "../poll";
import { CLOSED_STATE_TYPES, factoryLabelOf, failedLabelOf, hasFactoryLabel, LINEAR_FACTORY_LABEL, LINEAR_FAILED_LABEL, linearUser } from "./adapter";
import type { IssueUpdate, Labeling, LinearClient, LinearComment, LinearIssue } from "./client";
import { LinearError } from "./client";
import { isFactoryCommentId, linearCommentId } from "./comment-id";
import { pickState, type WantedState } from "./states";

export const REPOSITORY_GROUP = "Repository";

export interface LinearLinkConfig {
  defaultRepo: RepoFullName | null;
  organizationId: string;
}

type LinearRef = RefOf<"linear">;

const REFUSALS: Readonly<Record<IngestRefusal, string>> = {
  repo_unavailable: "The factory does not work on the repository this issue names. Ask the factory's owner to add and enable it, then remove and add the `factory` label again.",
  not_permitted: "The person who added the `factory` label may not file jobs with the factory. Guests and apps cannot, and neither can a member whose linked factory account has a role that cannot file.",
  no_repo: `The factory could not tell which repository this issue belongs to. Add one label from the \`${REPOSITORY_GROUP}\` group, or ask the factory's owner to set a default repository, then remove and add the \`factory\` label again.`,
};

const quoted = (text: string) => neutralize(text).split("\n").map((line) => `> ${line}`).join("\n");

function noteBody(note: SourceNote, jobUrl: string | null, plan: MovePlan | null): string | null {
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
    case "failed": {
      const where = plan?.stateName ? `The issue is in ${plan.stateName}${plan.failedLabeled ? ` with the \`${LINEAR_FAILED_LABEL}\` label` : ""}. ` : "";
      return [`**Marshal Factory** could not finish this issue because ${note.text}.`, `${where}The owner can retry the job from the dashboard${jobUrl ? ` at ${jobUrl}` : ""}.`].join("\n\n");
    }
    case "stage":
      switch (note.stage) {
        case "running":
          return note.attempt > 1 ? `**Marshal Factory** is working on this issue again (attempt ${note.attempt}).${jobUrl ? ` Follow the job at ${jobUrl}.` : ""}` : null;
        case "pr":
          return note.pr ? `**Marshal Factory** opened a pull request for this issue: ${note.pr.url}. Review and merge it on GitHub.` : null;
        case "merged":
          return null;
      }
  }
}

type Move = { state: WantedState; failedLabel: "add" | "remove" | null };

/** What a move will change, and where it leaves the issue, so the note's comment says only what is true once it is applied. */
type MovePlan = { update: IssueUpdate | null; stateName: string | null; failedLabeled: boolean };

/** Where the job's stage puts its issue. A note whose move points elsewhere is late, and moves nothing. */
const STAGE_STATE: Readonly<Record<Stage, WantedState>> = {
  queued: "in_progress",
  triage: "in_progress",
  investigating: "in_progress",
  implementing: "in_progress",
  verifying: "in_progress",
  waiting: "in_progress",
  pr: "in_review",
  merged: "done",
  failed: "todo",
};

const STAGE_MOVES: Readonly<Record<NoteStage, Move>> = {
  running: { state: "in_progress", failedLabel: "remove" },
  pr: { state: "in_review", failedLabel: null },
  merged: { state: "done", failedLabel: null },
};

function moveOf(note: SourceNote): Move | null {
  switch (note.kind) {
    case "claimed":
      return { state: "in_progress", failedLabel: null };
    case "question":
      return null;
    case "failed":
      return { state: "todo", failedLabel: "add" };
    case "stage":
      return STAGE_MOVES[note.stage];
  }
}

const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

const CLOSED_THREAD: SourceThread = { open: false, filed: false, fileable: false, title: "", body: "", repo: null };

const isClosed = (issue: LinearIssue) => issue.archived || CLOSED_STATE_TYPES.has(issue.stateType);

const filedOn = (issue: LinearIssue) => hasFactoryLabel(issue.labels) || !issue.labelsComplete;

function stopOf(issue: LinearIssue | null): "closed" | "unfiled" | null {
  if (!issue || isClosed(issue)) return "closed";
  return filedOn(issue) ? null : "unfiled";
}

export function linearLink(client: LinearClient, db: Queryable, config: LinearLinkConfig, budget: PollBudget = POLL): SourceLink<"linear"> {
  async function routeOf(issue: LinearIssue): Promise<RepoFullName | null> {
    const named = issue.labels.filter((l) => l.group !== null && sameName(l.group, REPOSITORY_GROUP)).map((l) => l.name);
    if (named.length === 0) return config.defaultRepo;
    const repos = (await listRepos(db)).map((r) => r.fullName);
    const matches = new Set(named.flatMap((name) => repos.filter((repo) => sameName(repo, name) || sameName(repo.slice(repo.indexOf("/") + 1), name))));
    return matches.size === 1 ? [...matches][0]! : null;
  }

  async function readIssue(ref: LinearRef): Promise<LinearIssue | null> {
    const issue = await client.issue(ref.issue);
    if (!issue) await client.assertOrganization(config.organizationId);
    return issue;
  }

  async function labelerFromHistory(ref: LinearRef): Promise<UserOf<"linear"> | null> {
    const label = factoryLabelOf((await client.issue(ref.issue))?.labels ?? []);
    const labeled = label ? (await client.labeling(ref.issue, label.id, [])).labeled : null;
    return labeled ? linearUser(labeled.by) : null;
  }

  async function post(ref: LinearRef, marker: string, body: string): Promise<Posted> {
    const id = linearCommentId(marker);
    try {
      await client.createComment({ id, issueId: ref.issue, body });
      return { commentId: id, action: "created" };
    } catch (error) {
      if (!(error instanceof LinearError)) throw error;
      const existing = await client.comment(id);
      if (!existing) throw error;
      if (!existing.archived) await client.updateComment(id, body);
      return { commentId: id, action: "edited" };
    }
  }

  /** Sets only what differs, so a replay changes nothing twice. A closed issue stays put unless the job merged. */
  async function planMove(ref: LinearRef, move: Move): Promise<MovePlan | null> {
    const issue = await client.issue(ref.issue);
    if (!issue || (isClosed(issue) && move.state !== "done")) return null;
    const target = pickState(await client.teamStates(issue.teamId), move.state);
    const stateId = target && target.id !== issue.stateId ? target.id : undefined;
    const failed = failedLabelOf(issue.labels);
    const removedLabelIds = move.failedLabel === "remove" && failed ? [failed.id] : undefined;
    const add = move.failedLabel === "add" && !failed ? (await client.labelsNamed(LINEAR_FAILED_LABEL)).find((l) => !l.archived) : undefined;
    const addedLabelIds = add ? [add.id] : undefined;
    const update = stateId || removedLabelIds || addedLabelIds ? { ...(stateId && { stateId }), ...(addedLabelIds && { addedLabelIds }), ...(removedLabelIds && { removedLabelIds }) } : null;
    return { update, stateName: target?.name ?? null, failedLabeled: add !== undefined || (failed !== undefined && !removedLabelIds) };
  }

  return defineLink("linear", {
    async verify(user, ref, act): Promise<Actor | null> {
      const person = act === "file" ? ((await labelerFromHistory(ref)) ?? user) : user;
      const principal = await principalOfExternal(db, "linear", person.id, config.organizationId);
      if (principal) return { actor: principal.actor, role: principal.role };
      if (act === "stop") return { actor: linearActor(person.id, person.name), role: "member" };
      const member = await client.user(person.id);
      return member?.active && !member.guest && !member.app ? { actor: linearActor(member.id, member.name), role: "member" } : null;
    },
    async current(ref) {
      const issue = await readIssue(ref);
      if (!issue) return CLOSED_THREAD;
      const open = !isClosed(issue);
      const filed = filedOn(issue);
      return { open, filed, fileable: open && filed && issue.stateType === "unstarted", title: issue.title, body: issue.body, repo: await routeOf(issue) };
    },
    post: (ref, marker, body) => post(ref, marker, body),
    async note(ref, marker, note, { jobUrl, stage }) {
      const move = moveOf(note);
      const plan = move && move.state === STAGE_STATE[stage] ? await planMove(ref, move) : null;
      const body = noteBody(note, jobUrl, plan);
      const posted = body === null ? null : await post(ref, marker, body);
      if (plan?.update) await client.updateIssue(ref.issue, plan.update);
      return posted;
    },
    refusal: (reason) => REFUSALS[reason],
    scan: (targets, options) => scanIssues(client, targets, options, budget, readIssue),
  });
}

const refusedSince = (labeling: Labeling, labeledAt: number) => labeling.comments.some((c) => Date.parse(c.updatedAt) >= labeledAt);

const byCreatedAt = (a: LinearComment, b: LinearComment) => Date.parse(a.createdAt) - Date.parse(b.createdAt);

async function* scanIssues(
  client: LinearClient,
  targets: PollTargets<LinearRef>,
  options: ScanOptions,
  budget: PollBudget,
  readIssue: (ref: LinearRef) => Promise<LinearIssue | null>,
): AsyncGenerator<SourceEvent> {
  const { tick } = options;
  const meter = pollMeter("linear", budget, ["ready", "questions", "stops", "labelers"], options);
  const refOf = (issue: LinearIssue): LinearRef => ({ source: "linear", issue: issue.id });

  meter.phase(4);
  const fresh: LinearIssue[] = [];
  let cursor: string | null = null;
  do {
    if (!meter.spend("ready")) break;
    const after: string | null = cursor;
    const page: { issues: LinearIssue[]; next: string | null } | null = await meter.tried({ page: after }, () => client.readyIssues(LINEAR_FACTORY_LABEL, LINEAR_FAILED_LABEL, after));
    if (!page) break;
    fresh.push(...page.issues.filter((i) => hasFactoryLabel(i.labels) && !targets.known.has(jobIdOf(refOf(i)))));
    cursor = page.next;
  } while (cursor);

  const open = [...targets.open].sort(byKey((o) => o.job));
  meter.phase(3);
  for (const { ref, askedAt } of rotated(open.filter((o) => o.askedAt), tick)) {
    if (!askedAt) continue;
    const replies = await allReplies(client, meter, ref, askedAt);
    for (const c of replies?.sort(byCreatedAt) ?? []) {
      if (!c.author || isFactoryCommentId(c.id)) continue;
      yield { kind: "answer", ref, replyId: c.id, body: c.body, at: c.createdAt, by: linearUser(c.author) };
    }
  }

  meter.phase(2);
  const readMissing = async (ref: LinearRef) => (meter.spend("stops") ? meter.tried({ issue: ref.issue }, async () => ({ issue: await readIssue(ref) })) : null);
  const ids = rotated(open, tick).map((o) => o.ref);
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    if (!meter.spend("stops")) continue;
    const found = await meter.tried({ issues: chunk.length }, () => client.issues(chunk.map((r) => r.issue)));
    if (!found) continue;
    for (const ref of chunk) {
      const read = found.has(ref.issue) ? { issue: found.get(ref.issue)! } : await readMissing(ref);
      const why = read && stopOf(read.issue);
      if (why) yield { kind: "stop", ref, why, by: null };
    }
  }

  meter.phase(1);
  let claims = 0;
  for (const issue of rotated(fresh.sort(byKey((i) => i.id)), tick)) {
    const ref = refOf(issue);
    const label = factoryLabelOf(issue.labels);
    if (!label || claims >= budget.maxNewClaims || !meter.spend("labelers")) continue;
    const refusals = INGEST_REFUSALS.map((reason) => linearCommentId(refusalMarker(reason, ref)));
    const labeling = await meter.tried({ issue: issue.id }, () => client.labeling(issue.id, label.id, refusals));
    if (!labeling?.labeled) continue;
    if (refusedSince(labeling, Date.parse(labeling.labeled.at))) continue;
    claims++;
    yield { kind: "file", ref, repo: null, task: taskOf(issue.title, issue.body), by: linearUser(labeling.labeled.by) };
  }
  meter.report();
}

async function allReplies(client: LinearClient, meter: PollMeter<"questions">, ref: LinearRef, askedAt: Date): Promise<LinearComment[] | null> {
  const replies: LinearComment[] = [];
  let cursor: string | null = null;
  do {
    if (!meter.spend("questions")) return null;
    const after: string | null = cursor;
    const page: { comments: LinearComment[]; next: string | null } | null = await meter.tried({ issue: ref.issue }, () => client.commentsSince(ref.issue, askedAt, after));
    if (!page) return null;
    replies.push(...page.comments);
    cursor = page.next;
  } while (cursor);
  return replies;
}

import { AS_FACTORY, AttemptNumber, can, type ExternalSource, externalIdOf, type JobId, jobIdOf, MAX_ATTEMPTS, noteEffectId, parseAnswer, type SourceRef } from "@factory/core";
import { effectLanded, type IntentState, isEnabledRepo, questionOf, schema, submitIntent } from "@factory/db";
import { eq } from "drizzle-orm";
import { type SourceEvent, taskOf } from "./events";
import { uuidOf } from "./ids";
import { intake, type IntakeDeps } from "./intake";
import type { SourceLink } from "./link";

export interface IngestDeps extends IntakeDeps {
  links: { readonly [S in ExternalSource]: SourceLink<S> | null };
}

export const INGEST_REFUSALS = ["repo_unavailable", "not_permitted", "job_pruned", "too_many_attempts"] as const;
export type IngestRefusal = (typeof INGEST_REFUSALS)[number];

/** One per thread and reason, so a repeat edits the refusal instead of posting another. */
export const refusalMarker = (reason: IngestRefusal, ref: SourceRef): string => `refused:${reason}:${externalIdOf(ref)}`;

/**
 * withdrawn: a file event's thread is closed or unfiled by the time it is read. stale_filing: the thread's last filing on a
 * failed job is the factory's own or predates the attempt's end, so a late delivery of it retries nothing. retry_open: a
 * retry of the failed job is already asked for. stale_attempt: the job left the attempt the relabel read. still_filed: a stop event's thread is open
 * and filed again. marking: the factory has not yet put back the label a retry needs. stale_reply: the reply was written
 * before the question was asked.
 */
export type DropReason =
  | "withdrawn"
  | "retry_open"
  | "stale_attempt"
  | "stale_filing"
  | "still_filed"
  | "marking"
  | "not_connected"
  | "ignored"
  | "no_job"
  | "not_permitted"
  | "no_open_question"
  | "stale_reply"
  | "empty_reply";

export type IngestOutcome =
  | { kind: "claimed"; job: JobId }
  | { kind: "refused"; ref: SourceRef; reason: IngestRefusal }
  | { kind: "intent"; job: JobId; state: IntentState }
  | { kind: "dropped"; why: DropReason };

type Of<K extends SourceEvent["kind"]> = Extract<SourceEvent, { kind: K }>;

const REFUSALS: Readonly<Record<IngestRefusal, (ref: SourceRef) => string>> = {
  repo_unavailable: (ref) => `The factory does not work on ${ref.repo}. Ask the factory's owner to add and enable the repository, then add the label again.`,
  not_permitted: (ref) => `Only people with write access to ${ref.repo} can file an issue with the factory.`,
  job_pruned: () => "The factory already finished a job for this issue, and its history has been deleted. Open a new issue to run it again.",
  too_many_attempts: () => `The factory has made ${MAX_ATTEMPTS} attempts at this issue, the most it makes for one job. Its attempts and why they failed are on the factory's dashboard.`,
};

const dropped = (why: DropReason): IngestOutcome => ({ kind: "dropped", why });

/** Applies one source event. Safe to run twice: the claim, the stop key, the answer key and each refusal comment dedupe. */
export async function ingest(deps: IngestDeps, event: SourceEvent): Promise<IngestOutcome> {
  if (event.kind === "ignore") return dropped("ignored");
  const link = deps.links[event.ref.source];
  if (!link) return dropped("not_connected");
  switch (event.kind) {
    case "file":
      return file(deps, link, event);
    case "stop":
      return stop(deps, link, event);
    case "answer":
      return answer(deps, link, event);
  }
}

async function file(deps: IngestDeps, link: SourceLink, event: Of<"file">): Promise<IngestOutcome> {
  const { ref } = event;
  const job = jobIdOf(ref);
  const refuse = async (reason: IngestRefusal): Promise<IngestOutcome> => {
    await link.post(ref, refusalMarker(reason, ref), REFUSALS[reason](ref));
    return { kind: "refused", ref, reason };
  };
  const [row] = await deps.db.select({ stage: schema.jobs.stage, stageAt: schema.jobs.stageAt, stopRequestedAt: schema.jobs.stopRequestedAt, attempt: schema.jobs.attempt }).from(schema.jobs).where(eq(schema.jobs.id, job));
  const failed = row?.stage === "failed" ? row : null;
  const thread = await link.current(ref);
  if (!thread.open || !thread.filed) return dropped("withdrawn");
  if (!(await isEnabledRepo(deps.db, event.repo))) return refuse("repo_unavailable");
  const endedAt = failed && (failed.stopRequestedAt ?? failed.stageAt);
  const filing = endedAt && link.lastFiled ? await link.lastFiled(ref) : undefined;
  if (endedAt && filing !== undefined && (!filing || filing.bot || filing.at <= endedAt)) return dropped("stale_filing");
  const actor = await link.verify(event.by, ref, "file");
  if (!actor || !can(actor.role, failed ? "retry_job" : "file")) return refuse("not_permitted");
  if (failed && endedAt) {
    const from = AttemptNumber.parse(failed.attempt);
    const note = (await link.retryNote?.(ref, event.by, endedAt)) ?? null;
    const requestId = filing ? uuidOf("retry", job, from, filing.at.toISOString()) : uuidOf("retry", job, from);
    const state = await submitIntent(deps.db, deps.tasks, actor, job, { kind: "retry_job", from, note, requestId, reason: "source" });
    if (state.ok) return { kind: "intent", job, state };
    switch (state.refusal) {
      case "too_many_attempts":
        return refuse("too_many_attempts");
      case "retry_open":
      case "stale_attempt":
        return dropped(state.refusal);
      default:
        return { kind: "intent", job, state };
    }
  }
  const result = await intake(deps, { source: ref.source, externalId: externalIdOf(ref), task: taskOf(thread.title, thread.body), repo: event.repo, by: actor.actor });
  return result.kind === "claimed" ? { kind: "claimed", job: result.claimed.job } : refuse(result.reason);
}

/**
 * Read again before stopping, so a label removed and added back, delivered late, does not stop the job. A retry from the
 * dashboard runs before the factory puts the label back, so until its note has landed, a missing label the poll inferred
 * is the factory's own lag, not a person's stop. A note that gave up never put the label back, so the poll never stops that
 * attempt; a person still can, from the issue or the dashboard.
 */
async function stop(deps: IngestDeps, link: SourceLink, event: Of<"stop">): Promise<IngestOutcome> {
  const job = jobIdOf(event.ref);
  const [row] = await deps.db.select({ attempt: schema.jobs.attempt }).from(schema.jobs).where(eq(schema.jobs.id, job));
  if (!row) return dropped("no_job");
  const thread = await link.current(event.ref);
  if (thread.open && thread.filed) return dropped("still_filed");
  if (event.by === null && row.attempt > 1) {
    const retried = noteEffectId(job, { kind: "retried", attempt: AttemptNumber.parse(row.attempt) });
    if (!(await effectLanded(deps.db, job, retried))) return dropped("marking");
  }
  const actor = event.by ? await link.verify(event.by, event.ref, "stop") : AS_FACTORY;
  if (!actor) return dropped("not_permitted");
  const state = await submitIntent(deps.db, deps.tasks, actor, job, { kind: "stop", requestId: uuidOf("stop", job, row.attempt), reason: "source" });
  return { kind: "intent", job, state };
}

/** The reply answers the job's one open question. The first answer wins, from the dashboard or the thread. */
async function answer(deps: IngestDeps, link: SourceLink, event: Of<"answer">): Promise<IngestOutcome> {
  const job = jobIdOf(event.ref);
  const [row] = await deps.db.select({ stage: schema.jobs.stage, question: schema.jobs.question }).from(schema.jobs).where(eq(schema.jobs.id, job));
  const question = row?.stage === "waiting" ? questionOf(row.question) : null;
  if (!question) return dropped("no_open_question");
  if (Date.parse(event.at) <= question.askedAt.getTime()) return dropped("stale_reply");
  const actor = await link.verify(event.by, event.ref, "answer");
  if (!actor) return dropped("not_permitted");
  const { option, text } = parseAnswer(question, event.body);
  if (option === null && text === "") return dropped("empty_reply");
  const requestId = uuidOf("answer", externalIdOf(event.ref), event.replyId);
  const state = await submitIntent(deps.db, deps.tasks, actor, job, { kind: "answer", questionId: question.id, option, text, requestId });
  return { kind: "intent", job, state };
}

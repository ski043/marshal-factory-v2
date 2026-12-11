import { AS_FACTORY, can, type ExternalSource, externalIdOf, type JobId, jobIdOf, parseAnswer, type SourceRef } from "@factory/core";
import { type IntentState, isEnabledRepo, questionOf, schema, submitIntent } from "@factory/db";
import { eq } from "drizzle-orm";
import { type SourceEvent, taskOf } from "./events";
import { uuidOf } from "./ids";
import { intake, type IntakeDeps } from "./intake";
import type { SourceLink } from "./link";

export interface IngestDeps extends IntakeDeps {
  links: { readonly [S in ExternalSource]: SourceLink<S> | null };
}

export const INGEST_REFUSALS = ["repo_unavailable", "not_permitted", "job_pruned"] as const;
export type IngestRefusal = (typeof INGEST_REFUSALS)[number];

/** One per thread and reason, so a repeat edits the refusal instead of posting another. */
export const refusalMarker = (reason: IngestRefusal, ref: SourceRef): string => `refused:${reason}:${externalIdOf(ref)}`;

/**
 * withdrawn: a file event's thread is closed or unfiled by the time it is read. still_filed: a stop event's thread is open
 * and filed again. stale_reply: the reply was written before the question was asked.
 */
export type DropReason = "withdrawn" | "still_filed" | "not_connected" | "ignored" | "no_job" | "not_permitted" | "no_open_question" | "stale_reply" | "empty_reply";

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
  const refuse = async (reason: IngestRefusal): Promise<IngestOutcome> => {
    await link.post(ref, refusalMarker(reason, ref), REFUSALS[reason](ref));
    return { kind: "refused", ref, reason };
  };
  const thread = await link.current(ref);
  if (!thread.open || !thread.filed) return dropped("withdrawn");
  if (!(await isEnabledRepo(deps.db, event.repo))) return refuse("repo_unavailable");
  const actor = await link.verify(event.by, ref, "file");
  if (!actor || !can(actor.role, "file")) return refuse("not_permitted");
  const result = await intake(deps, { source: ref.source, externalId: externalIdOf(ref), task: taskOf(thread.title, thread.body), repo: event.repo, by: actor.actor });
  return result.kind === "claimed" ? { kind: "claimed", job: result.claimed.job } : refuse(result.reason);
}

/** Read again before stopping, so a label removed and added back, delivered late, does not stop the job. */
async function stop(deps: IngestDeps, link: SourceLink, event: Of<"stop">): Promise<IngestOutcome> {
  const job = jobIdOf(event.ref);
  const [row] = await deps.db.select({ attempt: schema.jobs.attempt }).from(schema.jobs).where(eq(schema.jobs.id, job));
  if (!row) return dropped("no_job");
  const thread = await link.current(event.ref);
  if (thread.open && thread.filed) return dropped("still_filed");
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

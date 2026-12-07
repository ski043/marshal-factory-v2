import type { Actor, ExternalSource, JobId, QuestionId, RepoFullName, SourceRef, Stage } from "@factory/core";
import type { SourceEvent, SourceUser } from "./events";

export type SourceAct = "file" | "answer" | "stop";

/** The thread as the source shows it now, read before a claim so a stale or out-of-order delivery cannot file a withdrawn issue. */
export interface SourceThread {
  open: boolean;
  filed: boolean;
  title: string;
  body: string;
}

export interface PollTargets {
  repos: RepoFullName[];
  open: { job: JobId; ref: SourceRef; stage: Stage; question: { id: QuestionId; askedAt: Date } | null }[];
}

/** The outbound half of a source. It holds source credentials, so only Workflow tasks build one. */
export interface SourceLink<S extends ExternalSource = ExternalSource> {
  readonly source: S;
  /** The factory actor this user acts as, or null when the source shows they may not do `act`. */
  verify(user: SourceUser, ref: SourceRef, act: SourceAct): Promise<Actor | null>;
  current(ref: SourceRef): Promise<SourceThread>;
  /**
   * Writes or edits the one comment `marker` names on the thread, so a repeat edits instead of posting twice. `since`: no
   * earlier write under this marker can predate it, so the search for one may start there.
   */
  post(ref: SourceRef, marker: string, body: string, since?: Date | null): Promise<{ commentId: number; action: "created" | "edited" }>;
  /** The events the source's current state implies, for threads a missed webhook left behind. A source with no polling backup has none. */
  scan?(targets: PollTargets): AsyncIterable<SourceEvent>;
}

export * from "./github-link";
export * from "./ingest";

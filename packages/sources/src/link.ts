import type { Actor, ExternalSource, JobId, RepoFullName, SourceRef, ThreadState } from "@factory/core";
import type { SourceEvent, SourceUser } from "./events";

export type SourceAct = "file" | "answer" | "stop";

/** The thread as the source shows it now, read before a claim so a stale or out-of-order delivery cannot file a withdrawn issue. */
export interface SourceThread {
  open: boolean;
  filed: boolean;
  title: string;
  body: string;
}

/** What the factory already knows of a source's threads, so a scan reads only what could have been missed. */
export interface PollTargets {
  /** Enabled repos, the only ones whose threads can file a job. */
  repos: RepoFullName[];
  /** A thread with a job, at any stage, never files again. */
  known: ReadonlySet<JobId>;
  /** Jobs neither failed, merged nor asked to stop. `askedAt`: when the open question was asked, while the job waits. */
  open: { job: JobId; ref: SourceRef; askedAt: Date | null }[];
  /**
   * Failed jobs, which a person may retry by filing the thread again after `endedAt`: when the attempt began to end, its
   * stop request or else its failure. A person who stops by unlabeling and relabels before the stop lands is retrying.
   */
  failed: { job: JobId; ref: SourceRef; endedAt: Date }[];
}

export interface ScanOptions {
  /** Which tick this is; a scan cut short by its budget starts further along on the next one. */
  tick: number;
  log: (msg: string, fields: Record<string, unknown>) => void;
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
  /** Moves the thread to the state the job implies. Reads first, so a repeat finds it there and writes nothing. */
  mark(ref: SourceRef, state: ThreadState): Promise<void>;
  /** The retrying person's own words since `since` (the failure), as the retry note; null when they wrote none. */
  /**
   * Who filed the thread last and when, so a retry answers one filing once. Null when the source cannot tell, such as a
   * timeline too long to read: the retry then goes ahead, keyed to the attempt alone.
   */
  lastFiled?(ref: SourceRef): Promise<{ at: Date; by: SourceUser; bot: boolean } | null>;
  retryNote?(ref: SourceRef, by: SourceUser, since: Date): Promise<string | null>;
  /** The events the source's current state implies, for threads a missed webhook left behind. A source with no polling backup has none. */
  scan?(targets: PollTargets, options: ScanOptions): AsyncIterable<SourceEvent>;
}

export * from "./github-link";
export * from "./ingest";
export * from "./poll-targets";

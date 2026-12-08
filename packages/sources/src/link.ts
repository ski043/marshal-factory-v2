import type { Actor, ExternalSource, JobId, RefOf, RepoFullName, SourceNote, SourceRef, Stage } from "@factory/core";
import type { SourceEvent, SourceUser, UserOf } from "./events";
import type { IngestRefusal } from "./ingest";

export type SourceAct = "file" | "answer" | "stop";

/** The thread as the source shows it now, read before a claim so a stale or out-of-order delivery cannot file a withdrawn issue. */
export interface SourceThread {
  /** Not closed, canceled, archived or deleted. */
  open: boolean;
  /** Carries the factory label. */
  filed: boolean;
  /** May file a job now: open and filed, and in a state the source files from. */
  fileable: boolean;
  title: string;
  body: string;
  repo: RepoFullName | null;
}

/** What the factory already knows of a source's threads, so a scan reads only what could have been missed. */
export interface PollTargets<R extends SourceRef = SourceRef> {
  /** Enabled repos, the only ones whose threads can file a job. */
  repos: RepoFullName[];
  /** A thread with a job, at any stage, never files again. */
  known: ReadonlySet<JobId>;
  /** Jobs neither failed, merged nor asked to stop. `askedAt`: when the open question was asked, while the job waits. */
  open: { job: JobId; ref: R; askedAt: Date | null }[];
}

export interface ScanOptions {
  /** Which tick this is; a scan cut short by its budget starts further along on the next one. */
  tick: number;
  log: (msg: string, fields: Record<string, unknown>) => void;
}

export type Posted = { commentId: number | string; action: "created" | "edited" };

/** `since`: no earlier write under the note's marker can predate it, so the search for one may start there. */
export interface NoteContext {
  jobUrl: string | null;
  since: Date | null;
  /** The job's stage now, which a note written late may be behind. */
  stage: Stage;
}

/** The outbound half of a source. It holds source credentials, so only Workflow tasks build one, through `defineLink`. */
export interface SourceLink<S extends ExternalSource = ExternalSource> {
  readonly source: S;
  /** The factory actor this user acts as, or null when the source shows they may not do `act`. */
  verify(user: SourceUser, ref: SourceRef, act: SourceAct): Promise<Actor | null>;
  current(ref: SourceRef): Promise<SourceThread>;
  /** Writes or edits the one comment `marker` names on the thread, so a repeat edits instead of posting twice. `since` bounds the search as in `NoteContext`. */
  post(ref: SourceRef, marker: string, body: string, since?: Date | null): Promise<Posted>;
  /** Writes a job's note in the source's own words, under `marker` as `post` does. Null when the note writes no comment. */
  note(ref: SourceRef, marker: string, note: SourceNote, context: NoteContext): Promise<Posted | null>;
  refusal(reason: IngestRefusal, ref: SourceRef): string;
  /** The events the source's current state implies, for threads a missed webhook left behind. A source with no polling backup has none. */
  scan?(targets: PollTargets, options: ScanOptions): AsyncIterable<SourceEvent>;
}

export interface LinkImpl<S extends ExternalSource> {
  verify(user: UserOf<S>, ref: RefOf<S>, act: SourceAct): Promise<Actor | null>;
  current(ref: RefOf<S>): Promise<SourceThread>;
  post(ref: RefOf<S>, marker: string, body: string, since?: Date | null): Promise<Posted>;
  note(ref: RefOf<S>, marker: string, note: SourceNote, context: NoteContext): Promise<Posted | null>;
  refusal(reason: IngestRefusal, ref: RefOf<S>): string;
  scan?(targets: PollTargets<RefOf<S>>, options: ScanOptions): AsyncIterable<SourceEvent>;
}

export function defineLink<S extends ExternalSource>(source: S, impl: LinkImpl<S>): SourceLink<S> {
  const own = (ref: SourceRef): RefOf<S> => {
    if (ref.source !== source) throw new Error(`the ${source} link was handed a ${ref.source} thread`);
    return ref as RefOf<S>;
  };
  const ownUser = (user: SourceUser): UserOf<S> => {
    if (user.source !== source) throw new Error(`the ${source} link was handed a ${user.source} user`);
    return user as UserOf<S>;
  };
  const { scan } = impl;
  return {
    source,
    verify: (user, ref, act) => impl.verify(ownUser(user), own(ref), act),
    current: (ref) => impl.current(own(ref)),
    post: (ref, marker, body, since) => impl.post(own(ref), marker, body, since),
    note: (ref, marker, note, context) => impl.note(own(ref), marker, note, context),
    refusal: (reason, ref) => impl.refusal(reason, own(ref)),
    ...(scan && {
      scan: (targets: PollTargets, options: ScanOptions) =>
        scan({ ...targets, open: targets.open.filter((o): o is PollTargets<RefOf<S>>["open"][number] => o.ref.source === source) }, options),
    }),
  };
}

export * from "./github-link";
export * from "./ingest";
export * from "./poll";
export * from "./poll-targets";
export * from "./linear/client";
export * from "./linear/link";
export * from "./linear/states";

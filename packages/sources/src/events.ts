import type { ExternalSource, RepoFullName, SourceRef } from "@factory/core";

/** Not yet a factory actor: only `SourceLink.verify` turns a source user into one. */
export interface SourceUser {
  source: ExternalSource;
  id: number;
  login: string;
}

export type IgnoreWhy = "not_issues" | "other_label" | "pull_request" | "bot" | "action" | "unrecognized";

/** JSON-safe, because it travels as a task argument. */
export type SourceEvent =
  | { kind: "file"; ref: SourceRef; repo: RepoFullName; task: string; by: SourceUser }
  | { kind: "stop"; ref: SourceRef; why: "unlabeled" | "closed"; by: SourceUser | null }
  | { kind: "answer"; ref: SourceRef; replyId: string; body: string; at: string; by: SourceUser }
  | { kind: "ignore"; why: IgnoreWhy };

/** The inbound half of a source. Pure, so the web app can run it on a verified delivery. */
export interface SourceAdapter<S extends ExternalSource, D> {
  readonly source: S;
  /** Malformed or irrelevant input becomes `ignore`, never a throw. */
  parse(delivery: D): SourceEvent;
}

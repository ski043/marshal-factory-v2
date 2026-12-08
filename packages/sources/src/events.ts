import { type ExternalSource, RepoFullName, SourceRef } from "@factory/core";
import { clip, TASK_MAX } from "@factory/events";
import { z } from "zod";

/** A thread's title and body, as the job's task. */
export const taskOf = (title: string, body: string): string => clip(body.trim() ? `${title.trim()}\n\n${body.trim()}` : title.trim(), TASK_MAX);

/** Not yet a factory actor: only `SourceLink.verify` turns a source user into one. */
export const SourceUser = z.discriminatedUnion("source", [
  z.strictObject({ source: z.literal("github"), id: z.number().int().positive(), login: z.string().min(1).max(100) }),
  z.strictObject({ source: z.literal("linear"), id: z.uuid(), name: z.string().min(1).max(100) }),
]);
export type SourceUser = z.infer<typeof SourceUser>;
export type UserOf<S extends ExternalSource> = Extract<SourceUser, { source: S }>;

export const IgnoreWhy = z.enum(["not_issues", "other_label", "pull_request", "bot", "outsider", "unrecognized"]);
export type IgnoreWhy = z.infer<typeof IgnoreWhy>;

/** JSON-safe, because it travels as a task argument. */
export const SourceEvent = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("file"), ref: SourceRef, repo: RepoFullName.nullable(), task: z.string(), by: SourceUser }),
  z.strictObject({ kind: z.literal("stop"), ref: SourceRef, why: z.enum(["unlabeled", "closed", "unfiled"]), by: SourceUser.nullable() }),
  z.strictObject({ kind: z.literal("answer"), ref: SourceRef, replyId: z.string(), body: z.string(), at: z.iso.datetime({ offset: true }), by: SourceUser }),
  z.strictObject({ kind: z.literal("ignore"), why: IgnoreWhy }),
]);
export type SourceEvent = z.infer<typeof SourceEvent>;

/** The inbound half of a source. Pure, so the web app can run it on a verified delivery. */
export interface SourceAdapter<S extends ExternalSource, D> {
  readonly source: S;
  /** Malformed or irrelevant input becomes `ignore`, never a throw. */
  parse(delivery: D): SourceEvent;
}

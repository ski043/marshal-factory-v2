import { z } from "zod";
import { AttemptNumber, type JobId } from "./ids";
import { MERGE_METHODS } from "./merge-decision";
import { hashOf } from "./pr-view";
import { QuestionId } from "./questions";
import type { ExternalSource } from "./source-ref";

export const EffectId = z.string().min(1).max(200).brand<"EffectId">();
export type EffectId = z.infer<typeof EffectId>;

const sha = z.string().regex(/^[0-9a-f]{40}$/);
const reasons = z.array(z.string().max(500)).max(40);

export const MERGE_TRIGGERS = ["auto", "owner"] as const;
export type MergeTrigger = (typeof MERGE_TRIGGERS)[number];

export const COMMENT_EVENTS = ["decided", "merged", "stopped", "reverted", "revert_failed"] as const;

const checkNames = z.array(z.string().min(1).max(200)).max(50);

export const NOTE_LIMITS = { text: 2_000, option: 500, options: 3, failure: 1_000 } as const;

export const NOTE_STAGES = ["running", "pr", "merged"] as const;
export type NoteStage = (typeof NOTE_STAGES)[number];

export const SourceNote = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("claimed") }),
  z.strictObject({ kind: z.literal("question"), questionId: QuestionId, text: z.string().max(NOTE_LIMITS.text), options: z.array(z.string().max(NOTE_LIMITS.option)).max(NOTE_LIMITS.options) }),
  z.strictObject({ kind: z.literal("failed"), stageEventId: z.string().min(1).max(500), text: z.string().max(NOTE_LIMITS.failure) }),
  z.strictObject({
    kind: z.literal("stage"),
    attempt: AttemptNumber,
    stage: z.enum(NOTE_STAGES),
    pr: z.strictObject({ number: z.number().int().positive(), url: z.string().max(500) }).nullable(),
  }),
]);
export type SourceNote = z.infer<typeof SourceNote>;

/** GitHub's issue shows the PR itself, so only Linear hears of each stage. */
export const NOTES_BY_SOURCE: { readonly [S in ExternalSource]: ReadonlySet<SourceNote["kind"]> } = {
  github: new Set(["claimed", "question", "failed"]),
  linear: new Set(["claimed", "question", "failed", "stage"]),
};

export const Effect = z.discriminatedUnion("op", [
  z.strictObject({
    op: z.literal("merge_pr"),
    id: EffectId,
    number: z.number().int().positive(),
    headSha: sha,
    method: z.enum(MERGE_METHODS),
    via: z.enum(MERGE_TRIGGERS),
    approval: z.string().max(200).nullable(),
  }),
  z.strictObject({
    op: z.literal("revert_pr"),
    id: EffectId,
    mergeId: z.string().min(1).max(200),
    retry: z.boolean(),
    number: z.number().int().positive(),
    redSha: sha,
    comparedSha: sha.nullable(),
    failed: checkNames,
  }),
  z.strictObject({
    op: z.literal("merge_revert"),
    id: EffectId,
    mergeId: z.string().min(1).max(200),
    number: z.number().int().positive(),
    revertNumber: z.number().int().positive(),
    /** The head revert_pr returned: the PUT is pinned to it, so a revert someone pushed to is never merged. */
    revertHead: sha,
    method: z.enum(MERGE_METHODS),
    redSha: sha,
    comparedSha: sha.nullable(),
    failed: checkNames,
  }),
  z.strictObject({ op: z.literal("pr_comment"), id: EffectId, number: z.number().int().positive(), event: z.enum(COMMENT_EVENTS), cause: z.string().min(1).max(200) }),
  z.strictObject({ op: z.literal("close_pr"), id: EffectId, number: z.number().int().positive(), headSha: sha, reason: z.literal("superseded"), byAttempt: AttemptNumber }),
  z.strictObject({ op: z.literal("source_note"), id: EffectId, note: SourceNote }),
]);
export type Effect = z.infer<typeof Effect>;
export type EffectOp = Effect["op"];
export type EffectOf<Op extends EffectOp> = Extract<Effect, { op: Op }>;

export const EffectResult = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("merged"), mergeSha: sha, method: z.enum(MERGE_METHODS), mainBefore: sha.nullable().optional() }),
  z.strictObject({ kind: z.literal("revert_opened"), number: z.number().int().positive(), headSha: sha, found: z.boolean() }),
  z.strictObject({ kind: z.literal("head_moved") }),
  z.strictObject({ kind: z.literal("blocked"), message: z.string().max(1_000) }),
  z.strictObject({ kind: z.literal("refused"), reasons }),
  z.strictObject({ kind: z.literal("commented"), commentId: z.union([z.number().int().positive(), z.string().min(1).max(100)]), action: z.enum(["created", "edited"]) }),
  z.strictObject({ kind: z.literal("noted") }),
  z.strictObject({ kind: z.literal("closed"), commentId: z.number().int().positive() }),
  z.strictObject({ kind: z.literal("already_closed") }),
  z.strictObject({ kind: z.literal("already_merged") }),
]);
export type EffectResult = z.infer<typeof EffectResult>;

type ResultKinds = { merge_pr: "merged" | "head_moved" | "blocked" | "refused"; revert_pr: "revert_opened" | "refused"; merge_revert: "merged" | "blocked" | "refused"; pr_comment: "commented" | "refused";
  close_pr: "closed" | "already_closed" | "already_merged" | "refused";
  source_note: "commented" | "noted" | "refused";
};
export type EffectResultOf<Op extends EffectOp> = Extract<EffectResult, { kind: ResultKinds[Op] }>;

export const mergeEffectId = (job: string, head: string, trigger: "auto" | { approval: string }) => `merge:${job}:${head}:${trigger === "auto" ? "auto" : trigger.approval}` as EffectId;
/** A merge id is `<job>#<attempt>`: one merge per attempt, and every watch and revert id derives from it. */
export const mergeIdOf = (job: string, attempt: number) => `${job}#${attempt}`;
export const attemptOfMergeId = (mergeId: string) => Number(mergeId.slice(mergeId.lastIndexOf("#") + 1));

export const revertEffectId = (mergeId: string, retry: boolean) => `revert:${mergeId}${retry ? ":retry" : ""}` as EffectId;
export const revertMergeEffectId = (mergeId: string, retry: boolean) => `revert-merge:${mergeId}${retry ? ":retry" : ""}` as EffectId;
export const commentEffectId = (job: string, number: number, cause: string) => `comment:${job}:${number}:${cause}` as EffectId;
export const closeEffectId = (job: string, number: number, requestId: string) => `close-pr:${job}:${number}:${requestId}` as EffectId;

function noteTail(note: SourceNote): string {
  switch (note.kind) {
    case "claimed":
      return "claimed";
    case "question":
      return note.questionId;
    case "failed":
      return `failed:${note.stageEventId}`;
    case "stage":
      return `stage:${note.attempt}:${note.stage}`;
  }
}

export function noteEffectId(job: JobId, note: SourceNote): EffectId {
  const tail = noteTail(note);
  const id = `note:${job}:${tail}`;
  return EffectId.parse(id.length <= 200 ? id : `note:${hashOf([job, tail])}`);
}

export type EffectState =
  | { state: "none" }
  | { state: "in_flight"; attempt: number; runId: string; leaseUntil: Date }
  | { state: "retry"; attempt: number; nextAt: Date; error: string }
  | { state: "done"; attempt: number; result: EffectResult }
  | { state: "gave_up"; attempt: number; error: string };

export interface EffectView {
  effect: Effect;
  /** When its first attempt started: nothing it wrote to the world can be older. */
  startedAt: Date;
  state: Exclude<EffectState, { state: "none" }>;
}

export const EFFECT_RETRY = { attempts: 6, firstMs: 30_000, factor: 2, maxMs: 15 * 60_000, leaseMs: 5 * 60_000 } as const;

export function effectBackoff(attempt: number, now: Date): Date | null {
  if (attempt >= EFFECT_RETRY.attempts) return null;
  return new Date(now.getTime() + Math.min(EFFECT_RETRY.maxMs, EFFECT_RETRY.firstMs * EFFECT_RETRY.factor ** (attempt - 1)));
}

export type EffectNext = { kind: "perform"; attempt: number; fresh: boolean } | { kind: "wait"; until: Date } | { kind: "settled" };

export function nextEffectAttempt(s: EffectState, runId: string, now: Date): EffectNext {
  switch (s.state) {
    case "none":
      return { kind: "perform", attempt: 1, fresh: true };
    case "in_flight":
      if (s.runId === runId) return { kind: "perform", attempt: s.attempt, fresh: false };
      return now >= s.leaseUntil ? { kind: "perform", attempt: s.attempt + 1, fresh: true } : { kind: "wait", until: s.leaseUntil };
    case "retry":
      return now >= s.nextAt ? { kind: "perform", attempt: s.attempt + 1, fresh: true } : { kind: "wait", until: s.nextAt };
    case "done":
    case "gave_up":
      return { kind: "settled" };
  }
}

/** Merged at the pinned head by the App, which authored the PR: a human's merge of the same head stays the observer's to record. */
export const mergedByFactory = (pull: { headSha: string; mergedSha: string | null; mergedBy: string | null; author: string }, e: Pick<EffectOf<"merge_pr">, "headSha">) =>
  pull.headSha === e.headSha && pull.mergedSha !== null && pull.mergedBy === pull.author;

export const isOpenEffect = (v: Pick<EffectView, "state">) => v.state.state === "in_flight" || v.state.state === "retry";

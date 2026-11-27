import { z } from "zod";
import { MERGE_METHODS } from "./merge-decision";

/** Derived from the cause, never random: merge:<job>:<head>:auto, merge:<job>:<head>:<approval request id>, comment:<job>:<number>:<cause>. */
export const EffectId = z.string().min(1).max(200).brand<"EffectId">();
export type EffectId = z.infer<typeof EffectId>;

const sha = z.string().regex(/^[0-9a-f]{40}$/);
const reasons = z.array(z.string().max(500)).max(40);

export const MERGE_TRIGGERS = ["auto", "owner"] as const;
export type MergeTrigger = (typeof MERGE_TRIGGERS)[number];

export const COMMENT_EVENTS = ["decided", "merged"] as const;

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
  z.strictObject({ op: z.literal("pr_comment"), id: EffectId, number: z.number().int().positive(), event: z.enum(COMMENT_EVENTS), cause: z.string().min(1).max(200) }),
]);
export type Effect = z.infer<typeof Effect>;
export type EffectOp = Effect["op"];
export type EffectOf<Op extends EffectOp> = Extract<Effect, { op: Op }>;

export const EffectResult = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("merged"), mergeSha: sha, method: z.enum(MERGE_METHODS) }),
  z.strictObject({ kind: z.literal("head_moved") }),
  z.strictObject({ kind: z.literal("blocked"), message: z.string().max(1_000) }),
  z.strictObject({ kind: z.literal("refused"), reasons }),
  z.strictObject({ kind: z.literal("commented"), commentId: z.number().int().positive(), action: z.enum(["created", "edited"]) }),
]);
export type EffectResult = z.infer<typeof EffectResult>;

/** What each op may answer; a perform function that returns another kind is a bug the type catches. */
export type EffectResultOf<Op extends EffectOp> = Op extends "merge_pr" ? Extract<EffectResult, { kind: "merged" | "head_moved" | "blocked" | "refused" }> : Extract<EffectResult, { kind: "commented" | "refused" }>;

export const mergeEffectId = (job: string, head: string, trigger: "auto" | { approval: string }) => `merge:${job}:${head}:${trigger === "auto" ? "auto" : trigger.approval}` as EffectId;
export const commentEffectId = (job: string, number: number, cause: string) => `comment:${job}:${number}:${cause}` as EffectId;

export type EffectState =
  | { state: "none" }
  | { state: "in_flight"; attempt: number; runId: string; leaseUntil: Date }
  | { state: "retry"; attempt: number; nextAt: Date; error: string }
  | { state: "done"; attempt: number; result: EffectResult }
  | { state: "gave_up"; attempt: number; error: string };

export interface EffectView {
  effect: Effect;
  state: Exclude<EffectState, { state: "none" }>;
}

export const EFFECT_RETRY = { attempts: 6, firstMs: 30_000, factor: 2, maxMs: 15 * 60_000, leaseMs: 5 * 60_000 } as const;

/** The wait after a transient failure of `attempt`: 30 s, 1, 2, 4, 8 min, then 15; null once the attempts are spent. */
export function effectBackoff(attempt: number, now: Date): Date | null {
  if (attempt >= EFFECT_RETRY.attempts) return null;
  return new Date(now.getTime() + Math.min(EFFECT_RETRY.maxMs, EFFECT_RETRY.firstMs * EFFECT_RETRY.factor ** (attempt - 1)));
}

export type EffectNext = { kind: "perform"; attempt: number; fresh: boolean } | { kind: "wait"; until: Date } | { kind: "settled" };

/**
 * Pure. An in_flight past its lease, or a retry past nextAt, is the next attempt; an in_flight of this very run (a Render
 * retry of the same run) performs the same attempt again without a new effect.started.
 */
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

export const isOpenEffect = (v: Pick<EffectView, "state">) => v.state.state === "in_flight" || v.state.state === "retry";

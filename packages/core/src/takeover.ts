import type { ActorId } from "./actors";
import type { EndedCommand } from "./commands";
import type { Effect, MergeTrigger } from "./effects";
import type { JobProgress, JobStep, ReactorFact } from "./job-steps";
import { handBackText } from "./prompts";
import type { Stage } from "./stages";
import type { TurnCause } from "./turns";

export interface Driver {
  by: ActorId;
  since: Date;
  lastActiveAt: Date;
}

/** An inbox reminder, never an automatic hand back. */
export const DRIVER_IDLE_MS = 4 * 3_600_000;

/** The attempt's driver. Null once the job is failed or merged: a driver never outlives the attempt's working stages. */
export function driverOf(p: Pick<JobProgress, "job" | "driver">): Driver | null {
  return p.job.stage === "failed" || p.job.stage === "merged" ? null : p.driver;
}

export type Origin = "factory" | "human" | "world";

export type CauseClass = Exclude<TurnCause["kind"], "changes"> | `changes:${Extract<TurnCause, { kind: "changes" }>["from"]}`;
export const CAUSE_ORIGIN = {
  start: "factory",
  follow_up: "factory",
  ci_fix: "factory",
  conflict: "factory",
  "changes:review": "factory",
  answer: "human",
  steer: "human",
  "changes:owner": "human",
} as const satisfies Record<CauseClass, Origin>;

export type EffectClass = Exclude<Effect["op"], "merge_pr"> | `merge_pr:${MergeTrigger}`;
export const EFFECT_ORIGIN = {
  "merge_pr:auto": "factory",
  pr_comment: "factory",
  revert_pr: "factory",
  merge_revert: "factory",
  "merge_pr:owner": "human",
  close_pr: "human",
} as const satisfies Record<EffectClass, Origin>;

export const FACT_ORIGIN = {
  attempt_opened: "human",
  retry_refused: "human",
  control_settled: "world",
  job_settled: "world",
  pr_observed: "world",
  human_merge: "world",
  merge_decided: "world",
  watch_ended: "world",
} as const satisfies Record<ReactorFact["kind"], Origin>;

const causeClass = (cause: TurnCause): CauseClass => (cause.kind === "changes" ? `changes:${cause.from}` : cause.kind);

const effectClass = (effect: Effect): EffectClass => (effect.op === "merge_pr" ? `merge_pr:${effect.via}` : effect.op);

/** requestTurn refuses a factory cause while a driver holds the job, so the write is as exact as the filter. */
export const causeOrigin = (cause: TurnCause): Origin => CAUSE_ORIGIN[causeClass(cause)];

/** Whom a step is for. A new JobStep kind, turn cause, effect op or reactor fact does not compile until it answers. */
export function originOf(step: JobStep): Origin {
  switch (step.kind) {
    case "request_turn":
      return causeOrigin(step.cause);
    case "perform_effect":
      return EFFECT_ORIGIN[effectClass(step.effect)];
    case "record":
      return FACT_ORIGIN[step.fact.kind];
    case "collect_evidence":
      return "factory";
    case "deliver_control":
      return "human";
    // Holding these would strand a crashed turn, leave a finished turn without its PR, or hide a merge a human made on GitHub.
    case "dispatch_turn":
    case "check_run":
    case "revive_turn":
    case "end_lost_turn":
    case "follow_turn":
    case "end_pending_turn":
    case "abandon_turn":
    case "cancel_run":
    case "dispatch_pr":
    case "revive_pr":
    case "observe_pr":
    case "find_pr":
    case "observe_main":
    case "request_stop":
    case "cancel_effect":
    case "release":
    case "wait":
      return "world";
  }
}

/** A steer is refused at waiting, so a note there is too; the open question's answer turn carries the commands instead. */
export function handBackSteer(stage: Stage, note: string | null, sinceTurn: readonly EndedCommand[]): { steer: string | null } | { refused: "no_control" } {
  if (stage === "waiting") return note?.trim() ? { refused: "no_control" } : { steer: null };
  return { steer: handBackText(note, sinceTurn) };
}

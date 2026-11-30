import { type AttemptNumber, attemptOfMergeId, type JobId } from "@factory/core";
import { attemptOf } from "./factory";
import { clip } from "./limits";
import type { StoredEvent } from "./registry";

export const ACTIVITY_ACTIONS = [
  "filed",
  "answered",
  "steered",
  "interrupted",
  "stopped",
  "took_over",
  "handed_back",
  "forced_hand_back",
  "approved_merge",
  "retried_job",
  "retried_pr",
  "retried_revert",
  "dismissed",
  "ran_command",
] as const;
export type ActivityAction = (typeof ACTIVITY_ACTIONS)[number];

/** A logged event as listActivity and the job feed both have it. `source` is the events column, which job.claimed sets to the person. */
export interface LoggedFact {
  key: string;
  at: string;
  job: JobId;
  source: string;
  event: StoredEvent;
}

export interface Activity {
  key: string;
  at: string;
  /** An ActorId, or the bare login a Phase 2 fact stored. resolveActors names both. */
  actor: string;
  action: ActivityAction;
  job: JobId;
  /** Null when the fact names its attempt only through a turn or question id. */
  attempt: AttemptNumber | null;
  detail: string;
}

type Described = Pick<Activity, "actor" | "action" | "attempt" | "detail">;
type PayloadOf<T extends StoredEvent["type"]> = Extract<StoredEvent, { type: T }>["payload"];

export const DETAIL_MAX = 200;
const ONE = 1 as AttemptNumber;
const CONTROL_ACTION = { steer: "steered", interrupt: "interrupted", stop: "stopped" } as const satisfies Record<PayloadOf<"control.requested">["kind"], ActivityAction>;
const DRIVER_ACTION = { take_over: "took_over", hand_back: "handed_back", force: "forced_hand_back" } as const satisfies Record<PayloadOf<"driver.changed">["how"], ActivityAction>;

/** One row per event type a person can cause. A row that returns null marks a fact of that type the factory wrote for itself. */
export const ACTIVITY = {
  "job.claimed": (p, source) => ({ actor: source, action: "filed", attempt: ONE, detail: p.title }),
  "answer.recorded": (p) => ({ actor: p.by, action: "answered", attempt: null, detail: p.text.trim() || `Option ${(p.option ?? 0) + 1}` }),
  "control.requested": (p) => (p.reason === "pr_closed" ? null : { actor: p.by, action: CONTROL_ACTION[p.kind], attempt: attemptOf(p.attempt), detail: p.text ?? "" }),
  "merge.approved": (p) => ({ actor: p.by, action: "approved_merge", attempt: p.attempt, detail: `at ${p.head_sha.slice(0, 7)}` }),
  "pr_retry.requested": (p) => ({ actor: p.by, action: "retried_pr", attempt: null, detail: "" }),
  "revert.retry_requested": (p) => ({ actor: p.by, action: "retried_revert", attempt: attemptOfMergeId(p.merge_id) as AttemptNumber, detail: "" }),
  "attempt.retry_requested": (p) => ({ actor: p.by, action: "retried_job", attempt: p.from, detail: p.note ?? "" }),
  "driver.changed": (p) => ({ actor: p.by, action: DRIVER_ACTION[p.how], attempt: p.attempt, detail: p.note ?? "" }),
  "attention.dismissed": (p) => ({ actor: p.by, action: "dismissed", attempt: p.attempt, detail: p.item_key }),
  "command.requested": (p) => ({ actor: p.by, action: "ran_command", attempt: null, detail: p.text }),
} satisfies { [T in StoredEvent["type"]]?: (payload: PayloadOf<T>, source: string) => Described | null };

export type HumanType = keyof typeof ACTIVITY;

export const HUMAN_TYPES: readonly HumanType[] = Object.keys(ACTIVITY) as HumanType[];

const isHuman = (type: string): type is HumanType => Object.hasOwn(ACTIVITY, type);

export function activityOf(facts: readonly LoggedFact[]): Activity[] {
  return facts.flatMap(({ key, at, job, source, event }) => {
    if (!isHuman(event.type)) return [];
    const row = (ACTIVITY[event.type] as (payload: unknown, source: string) => Described | null)(event.payload, source);
    return row ? [{ key, at, job, ...row, detail: clip(row.detail, DETAIL_MAX) }] : [];
  });
}

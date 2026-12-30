import { type AttemptNumber, attemptOfMergeId, describeRepoPolicyChanges, describeSettingsChanges, sanitizeDisplay } from "@factory/core";
import { attemptOf, FACTORY_CONTROL_REASONS } from "./factory";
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
  "invited",
  "revoked_invite",
  "joined",
  "removed",
  "changed_settings",
  "confirmed_key_backup",
  "changed_repo_policy",
  "added_repo",
  "enabled_repo",
  "disabled_repo",
  "saved_secret",
  "removed_secret",
  "exposed_secret_to_checks",
  "withheld_secret_from_checks",
  "linked_account",
  "unlinked_account",
  "saved_source",
] as const;
export type ActivityAction = (typeof ACTIVITY_ACTIONS)[number];

export interface LoggedFact {
  key: string;
  at: string;
  source: string;
  event: StoredEvent;
}

export interface Activity {
  key: string;
  at: string;
  actor: string;
  action: ActivityAction;
  attempt: AttemptNumber | null;
  detail: string;
}

type Described = Pick<Activity, "actor" | "action" | "attempt" | "detail">;
type PayloadOf<T extends StoredEvent["type"]> = Extract<StoredEvent, { type: T }>["payload"];

export const DETAIL_MAX = 200;
const ONE = 1 as AttemptNumber;
const CONTROL_ACTION = { steer: "steered", interrupt: "interrupted", stop: "stopped" } as const satisfies Record<PayloadOf<"control.requested">["kind"], ActivityAction>;
const PROVIDER_LABEL = { linear: "Linear", slack: "Slack" } as const satisfies Record<PayloadOf<"identity.linked">["provider"], string>;
const DRIVER_ACTION = { take_over: "took_over", hand_back: "handed_back", force: "forced_hand_back" } as const satisfies Record<PayloadOf<"driver.changed">["how"], ActivityAction>;

export const ACTIVITY = {
  "job.claimed": (p, source) => ({ actor: source, action: "filed", attempt: ONE, detail: p.title }),
  "answer.recorded": (p) => ({ actor: p.by, action: "answered", attempt: null, detail: p.text.trim() || `Option ${(p.option ?? 0) + 1}` }),
  "control.requested": (p) => (FACTORY_CONTROL_REASONS.includes(p.reason) ? null : { actor: p.by, action: CONTROL_ACTION[p.kind], attempt: attemptOf(p.attempt), detail: p.text ?? "" }),
  "merge.approved": (p) => ({ actor: p.by, action: "approved_merge", attempt: p.attempt, detail: `at ${p.head_sha.slice(0, 7)}` }),
  "pr_retry.requested": (p) => ({ actor: p.by, action: "retried_pr", attempt: null, detail: "" }),
  "pr.retried": (p) => ({ actor: p.by, action: "retried_pr", attempt: null, detail: "" }),
  "revert.retry_requested": (p) => ({ actor: p.by, action: "retried_revert", attempt: attemptOfMergeId(p.merge_id) as AttemptNumber, detail: "" }),
  "attempt.retry_requested": (p) => ({ actor: p.by, action: "retried_job", attempt: p.from, detail: p.note ?? "" }),
  "driver.changed": (p) => ({ actor: p.by, action: p.how === "force" && p.driver !== null ? "took_over" : DRIVER_ACTION[p.how], attempt: p.attempt, detail: p.note ?? "" }),
  "attention.dismissed": (p) => ({ actor: p.by, action: "dismissed", attempt: p.attempt, detail: p.item_key }),
  "command.requested": (p) => ({ actor: p.by, action: "ran_command", attempt: null, detail: p.text }),
  "member.invited": (p) => ({ actor: p.by, action: "invited", attempt: null, detail: "" }),
  "member.joined": (p) => ({ actor: p.github_login, action: "joined", attempt: null, detail: "" }),
  "member.removed": (p) => ({ actor: p.by, action: p.was === "invited" ? "revoked_invite" : "removed", attempt: null, detail: "" }),
  "settings.changed": (p) => ({ actor: p.by, action: "changed_settings", attempt: null, detail: describeSettingsChanges(p.changes) }),
  "repo.policy_changed": (p) => ({ actor: p.by, action: "changed_repo_policy", attempt: null, detail: describeRepoPolicyChanges(p.changes) }),
  "repo.added": (p) => ({ actor: p.by, action: "added_repo", attempt: null, detail: "" }),
  "repo.enabled_changed": (p) => ({ actor: p.by, action: p.enabled ? "enabled_repo" : "disabled_repo", attempt: null, detail: "" }),
  "repo.secret_saved": (p) => ({ actor: p.by, action: "saved_secret", attempt: null, detail: p.name }),
  "repo.secret_removed": (p) => ({ actor: p.by, action: "removed_secret", attempt: null, detail: p.name }),
  "repo.secret_checks_changed": (p) => ({ actor: p.by, action: p.checks ? "exposed_secret_to_checks" : "withheld_secret_from_checks", attempt: null, detail: p.name }),
  "identity.linked": (p) => ({ actor: p.by, action: "linked_account", attempt: null, detail: `${PROVIDER_LABEL[p.provider]} · ${p.display_name}` }),
  "key_backup.confirmed": (p) => ({ actor: p.by, action: "confirmed_key_backup", attempt: null, detail: "" }),
  "identity.unlinked": (p) => ({ actor: p.by, action: "unlinked_account", attempt: null, detail: PROVIDER_LABEL[p.provider] }),
  "source.saved": (p) => ({ actor: p.by, action: "saved_source", attempt: null, detail: "" }),
} satisfies { [T in StoredEvent["type"]]?: (payload: PayloadOf<T>, source: string) => Described | null };

export type HumanType = keyof typeof ACTIVITY;

export const HUMAN_TYPES: readonly HumanType[] = Object.keys(ACTIVITY) as HumanType[];

const isHuman = (type: string): type is HumanType => Object.hasOwn(ACTIVITY, type);

export function activityOf(facts: readonly LoggedFact[]): Activity[] {
  return facts.flatMap(({ key, at, source, event }) => {
    if (!isHuman(event.type)) return [];
    const row = (ACTIVITY[event.type] as (payload: unknown, source: string) => Described | null)(event.payload, source);
    return row ? [{ key, at, ...row, detail: clip(sanitizeDisplay(row.detail), DETAIL_MAX) }] : [];
  });
}

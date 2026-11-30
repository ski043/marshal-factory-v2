import { type ActionRefusal, MAX_ATTEMPTS } from "@factory/core";
import type { IntentRefusal } from "@factory/db";
import type { StoredEvent } from "@factory/events";

/** Why a control is disabled. A refused intent with the same reason reads the same. */
export const NO_TEXT: Readonly<Record<ActionRefusal, string>> = {
  role: "Your role does not allow this.",
  stopping: "The job is being stopped.",
  merging: "A merge is already under way.",
  not_offered: "This is not offered in the job's current state.",
  not_failed: "Only a failed job can be retried.",
  too_many_attempts: `This job has had ${MAX_ATTEMPTS} attempts, the most the factory starts for one job. File a new job instead.`,
  retry_open: "A retry is already under way.",
  no_control: "The job takes no message at its current stage.",
  terminal: "The job has ended.",
  not_started: "The attempt has no turn yet.",
  held_by: "Someone else has taken over this job.",
  not_driver: "Only the person who took over can hand back.",
  not_held: "Nobody has taken over this job.",
  command_open: "A command is still running.",
};

export function retryJobMessage(refusal: IntentRefusal): string {
  switch (refusal.refusal) {
    case "stale_attempt":
      return `Attempt ${refusal.attempt} has already started. The page shows it now.`;
    case "retry_open":
      return refusal.note ? `${NO_TEXT.retry_open} The first request's note: “${refusal.note}”` : NO_TEXT.retry_open;
    case "not_failed":
    case "too_many_attempts":
    case "role":
      return NO_TEXT[refusal.refusal];
    case "job_unknown":
      return "This job does not exist.";
    default:
      return NO_TEXT.not_offered;
  }
}

export function dismissMessage(refusal: IntentRefusal): string {
  switch (refusal.refusal) {
    case "item_changed":
      return "The job moved on since you saw this item. The inbox shows its current item.";
    case "role":
      return NO_TEXT.role;
    case "job_unknown":
      return "This job does not exist.";
    default:
      return "This item cannot be dismissed.";
  }
}

export type RetryClose = { number: number; merged: boolean };

export type RetryRefusal = Pick<Extract<StoredEvent, { type: "attempt.retry_refused" }>["payload"], "reason" | "detail"> & { close: RetryClose | null };

export function retryRefusedText({ reason, detail, close }: RetryRefusal): string {
  const name = close ? `PR #${close.number}` : "the PR";
  const message = detail.replace(/\.$/, "");
  switch (reason) {
    case "close_refused":
      if (close?.merged) return `${name} was merged on GitHub before the factory could close it, so its work is on main. Press Retry again only to start a new attempt anyway. That attempt is not told about ${name}.`;
      return `${close ? name : "The PR"} was not closed: ${message}. Close ${name} on GitHub, then press Retry again.`;
    case "close_failed":
      return `Closing ${name} kept failing: ${message}. Close ${name} on GitHub, then press Retry again.`;
    case "pr_not_owned":
      return detail;
  }
}

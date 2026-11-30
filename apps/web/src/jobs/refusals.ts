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

export type RetryRefusal = Pick<Extract<StoredEvent, { type: "attempt.retry_refused" }>["payload"], "reason" | "detail">;

/** decideRetry writes pr_not_owned as a whole sentence with its next step. A close refusal carries GitHub's message as it came. */
export function retryRefusedText(refusal: RetryRefusal, pr: { number: number } | null): string {
  const name = pr ? `PR #${pr.number}` : "the PR";
  const message = refusal.detail.replace(/\.$/, "");
  switch (refusal.reason) {
    case "close_refused":
      return `GitHub would not close ${name}: ${message}. Close ${name} on GitHub, then press Retry again.`;
    case "close_failed":
      return `Closing ${name} kept failing: ${message}. Close ${name} on GitHub, then press Retry again.`;
    case "pr_not_owned":
      return refusal.detail;
  }
}

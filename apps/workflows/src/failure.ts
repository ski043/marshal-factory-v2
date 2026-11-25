import { GitHubError } from "@factory/github";
import { statusOf } from "@factory/sandbox";

/**
 * Why a task step failed, decided once from what the Render and GitHub adapters throw.
 * - `transient`: the same call may succeed later (429, 5xx, a timeout, a dropped connection, anything unrecognized).
 *   Render retries the attempt; the last attempt gives up.
 * - `repeatable`: the same input fails the same way every time (a 4xx, or a step's own `Refused`). Retrying only burns attempts.
 * - `gone`: Render answered 404 or 410 for the sandbox the step works in.
 */
export type Failure = { kind: "transient" | "repeatable" | "gone"; detail: string };

/** A step's own verdict that its input can never succeed, such as a repo with no main branch. */
export class Refused extends Error {
  override readonly name = "Refused";
}

const DETAIL_MAX = 2_000;
const GITHUB_REPEATABLE = [400, 401, 404];

export function classify(error: unknown): Failure {
  const detail = (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).slice(0, DETAIL_MAX);
  if (error instanceof Refused) return { kind: "repeatable", detail };
  if (error instanceof GitHubError) {
    // GitHub answers a rate limit with 403, and a ref it has not caught up on after a push with 409 or 422.
    return { kind: GITHUB_REPEATABLE.includes(error.status) ? "repeatable" : "transient", detail };
  }
  const status = statusOf(error);
  if (status === undefined) return { kind: "transient", detail };
  if (status === 404 || status === 410) return { kind: "gone", detail };
  return { kind: status === 408 || status === 429 || status >= 500 ? "transient" : "repeatable", detail };
}

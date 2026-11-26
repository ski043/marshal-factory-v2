import type { TaskStarter, TurnId } from "@factory/core";
import { type Db, latestPrResult, revivePr } from "@factory/db";
import { isRetriablePrFailure } from "@factory/events";
import { PR_FAILURE_HINTS } from "../live/format";

export interface RetryPrDeps {
  db: Db;
  tasks: () => Promise<TaskStarter>;
}

/** Starts the next openPr run for a turn whose last PR result a retry can fix. Returns the refusal, or null once a run is on its way. */
export async function retryPr(deps: RetryPrDeps, turn: TurnId): Promise<string | null> {
  const result = await latestPrResult(deps.db, turn);
  if (result === null) return "This turn has no failed PR to retry.";
  if (result.kind === "opened") return "The PR is already open.";
  if (!isRetriablePrFailure(result.reason)) return `A retry cannot fix this. ${PR_FAILURE_HINTS[result.reason]}`;
  const revived = await revivePr(deps.db, await deps.tasks(), turn);
  if (revived === "done") return "The PR is already open.";
  if (revived === "not_done") return "This turn did not finish, so it has no PR to retry.";
  return null;
}

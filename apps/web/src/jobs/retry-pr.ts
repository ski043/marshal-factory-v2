import type { TaskStarter, TurnId } from "@factory/core";
import { type Db, latestPrResult, revivePr } from "@factory/db";
import { isRetriablePrFailure } from "@factory/events";
import { PR_FAILURE_HINTS } from "../live/format";

export interface RetryPrDeps {
  db: Db;
  tasks: () => Promise<TaskStarter>;
}

export type RetryPrResult = { kind: "retrying" } | { kind: "refused"; reason: string };

const refused = (reason: string): RetryPrResult => ({ kind: "refused", reason });

export async function retryPr(deps: RetryPrDeps, turn: TurnId): Promise<RetryPrResult> {
  const result = await latestPrResult(deps.db, turn);
  if (result === null) return refused("This turn has no failed PR to retry.");
  if (result.kind === "opened") return refused("The PR is already open.");
  if (!isRetriablePrFailure(result.reason)) return refused(`A retry cannot fix this. ${PR_FAILURE_HINTS[result.reason]}`);
  const revived = await revivePr(deps.db, await deps.tasks(), turn);
  if (revived === "done") return refused("The PR is already open.");
  if (revived === "not_done") return refused("This turn did not finish, so it has no PR to retry.");
  return { kind: "retrying" };
}

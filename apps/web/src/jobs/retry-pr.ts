import type { TaskStarter, TurnId } from "@factory/core";
import { type Db, isLatestTurn, revivePr, UnknownTurn } from "@factory/db";
import { PR_FAILURE_HINTS } from "../live/format";

export interface RetryPrDeps {
  db: Db;
  tasks: () => Promise<TaskStarter>;
}

export type RetryPrResult = { kind: "retrying" } | { kind: "refused"; reason: string };

const SUPERSEDED = "A later turn replaced this one, so its PR is no longer retried.";

const refused = (reason: string): RetryPrResult => ({ kind: "refused", reason });

export async function retryPr(deps: RetryPrDeps, turn: TurnId): Promise<RetryPrResult> {
  const latest = await isLatestTurn(deps.db, turn).catch((error: unknown) => {
    if (error instanceof UnknownTurn) return null;
    throw error;
  });
  if (latest === null) return refused("This job has no such turn.");
  if (!latest) return refused(SUPERSEDED);
  const revived = await revivePr(deps.db, await deps.tasks(), turn);
  if (revived === "superseded") return refused(SUPERSEDED);
  if (revived === "done") return refused("The PR is already open.");
  if (revived === "not_done") return refused("This turn did not finish, so it has no PR to retry.");
  if (revived === "waiting") return refused("The agent asked a question in this turn, so it opens no PR. Answer it instead.");
  if (typeof revived === "object" && "refused" in revived) return refused(`A retry cannot fix this. ${PR_FAILURE_HINTS[revived.refused]}`);
  return { kind: "retrying" };
}

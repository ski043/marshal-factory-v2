import type { TaskStarter, TurnId } from "@factory/core";
import { type Db, isLatestTurn, type PrRetryBlock, submitIntent, turnHome, UnknownTurn } from "@factory/db";
import { randomUUID } from "node:crypto";
import { PR_FAILURE_HINTS } from "../live/format";

export interface RetryPrDeps {
  db: Db;
  tasks: () => Promise<TaskStarter>;
}

export type RetryPrResult = { kind: "retrying" } | { kind: "refused"; reason: string };

const SUPERSEDED = "A later turn replaced this one, so its PR is no longer retried.";

const refused = (reason: string): RetryPrResult => ({ kind: "refused", reason });

function blockText(block: PrRetryBlock): string {
  if (typeof block === "object") return `A retry cannot fix this. ${PR_FAILURE_HINTS[block.refused]}`;
  switch (block) {
    case "superseded":
      return SUPERSEDED;
    case "done":
      return "The PR is already open.";
    case "not_done":
      return "This turn did not finish, so it has no PR to retry.";
    case "waiting":
      return "The agent asked a question in this turn, so it opens no PR. Answer it instead.";
  }
}

/** Records the owner's Retry PR and kicks the reactor, whose revive_pr step starts the openPr run. */
export async function retryPr(deps: RetryPrDeps, turn: TurnId, by: string): Promise<RetryPrResult> {
  const home = await turnHome(deps.db, turn).catch((error: unknown) => (error instanceof UnknownTurn ? null : Promise.reject(error)));
  if (!home) return refused("This job has no such turn.");
  if (!(await isLatestTurn(deps.db, turn))) return refused(SUPERSEDED);
  const submitted = await submitIntent(deps.db, deps.tasks, home.job, { kind: "retry_pr", turn, by, requestId: randomUUID() });
  if (submitted.ok) return { kind: "retrying" };
  return refused(submitted.refusal === "job_unknown" ? "This job has no such turn." : blockText(submitted.block));
}

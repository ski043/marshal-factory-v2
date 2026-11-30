import type { Principal, TaskStarter, TurnId } from "@factory/core";
import { PR_FAILURE_HINTS } from "@factory/events";
import { type Db, isLatestTurn, type PrRetryBlock, resolveActors, submitIntent, turnHome, UnknownTurn } from "@factory/db";
import { randomUUID } from "node:crypto";
import { noText } from "./refusals";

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

export async function retryPr(deps: RetryPrDeps, turn: TurnId, me: Principal): Promise<RetryPrResult> {
  const home = await turnHome(deps.db, turn).catch((error: unknown) => (error instanceof UnknownTurn ? null : Promise.reject(error)));
  if (!home) return refused("This job has no such turn.");
  if (!(await isLatestTurn(deps.db, turn))) return refused(SUPERSEDED);
  const submitted = await submitIntent(deps.db, deps.tasks, me, home.job, { kind: "retry_pr", turn, requestId: randomUUID() });
  if (submitted.ok) return { kind: "retrying" };
  if (submitted.refusal === "already_stopped") return refused("The job is stopped, so it opens no new PR.");
  if (submitted.refusal === "held_by") {
    const name = submitted.by ? (await resolveActors(deps.db, [submitted.by]))[submitted.by] : undefined;
    return refused(noText({ no: "held_by" }, name && name !== submitted.by ? name : null));
  }
  return refused(submitted.refusal === "not_allowed" && "block" in submitted ? blockText(submitted.block) : "This job has no such turn.");
}

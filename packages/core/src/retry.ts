import { z } from "zod";
import { attemptBranch } from "./branch";
import { AttemptNumber } from "./ids";
import type { JobProgress } from "./job-steps";
import { TurnOutcome } from "./turns";

export const NOTE_MAX = 4_000;
export const MAX_ATTEMPTS = 5;

export const FAILURE_CAUSES = ["turn_failed", "stop", "closed", "report", "watchdog", "reclaim"] as const;
export type FailureCause = (typeof FAILURE_CAUSES)[number];

export const RetryRecord = z.strictObject({
  of: AttemptNumber,
  by: z.string().min(1).max(100),
  request_id: z.uuid(),
  note: z.string().max(NOTE_MAX).nullable(),
  failure: z.strictObject({ cause: z.enum(FAILURE_CAUSES), outcome: TurnOutcome.nullable(), at: z.iso.datetime() }),
  pr: z.strictObject({ number: z.number().int().positive(), url: z.string().max(300), closedBy: z.enum(["factory", "human"]) }).nullable(),
  spendUsd: z.number().nonnegative(),
  keepSandboxUntil: z.iso.datetime(),
});
export type RetryRecord = z.infer<typeof RetryRecord>;

export interface RetryRequest {
  requestId: string;
  from: AttemptNumber;
  note: string | null;
  by: string;
  at: Date;
}

export interface RetryRow {
  requestId: string;
  from: number;
  note: string | null;
  by: string;
}

export interface RetryBrief {
  n: AttemptNumber;
  of: AttemptNumber;
  note: string | null;
  failure: string;
  previousPr: { number: number; url: string; closedBy: "factory" | "human" } | null;
  previousBranch: string;
}

const OUTCOME_TEXT: Readonly<Record<TurnOutcome, string>> = {
  done: "the turn finished",
  cancelled: "the turn was cancelled",
  interrupted: "the turn was interrupted",
  failed_agent: "the agent failed",
  failed_lost: "the turn's run was lost",
  failed_start: "the agent did not start",
  failed_protocol: "the agent broke the factory's protocol",
  failed_sandbox: "the sandbox failed",
  stopped_deadline: "the turn ran past its deadline",
  failed_no_github_app: "no GitHub App was set up",
  failed_github_not_installed: "the GitHub App was not installed on the repository",
  failed_not_connected: "the job's harness was not connected",
  failed_setup: "the repository's setup failed",
};

export function failureText(failure: Pick<RetryRecord["failure"], "cause" | "outcome">): string {
  switch (failure.cause) {
    case "stop":
      return "the owner stopped it";
    case "closed":
      return "its pull request was closed on GitHub";
    case "report":
      return "the agent reported that it could not do the task";
    case "watchdog":
    case "reclaim":
      return "an earlier version of the factory gave up on it";
    case "turn_failed":
      return failure.outcome ? `a turn failed: ${OUTCOME_TEXT[failure.outcome]}` : "a turn failed";
  }
}

export const isFailureCause = (cause: string | null): cause is FailureCause => FAILURE_CAUSES.includes(cause as FailureCause);

export function retryRecordOf(p: JobProgress, closed: { number: number; url: string; by: "factory" | "human" } | null): RetryRecord {
  const request = p.retry;
  const cause = p.job.stageCause;
  if (!request || !isFailureCause(cause)) throw new Error(`${p.job.id} has no open retry of a failed attempt`);
  return {
    of: p.attempt.n,
    by: request.by,
    request_id: request.requestId,
    note: request.note,
    failure: { cause, outcome: p.attempt.turns.at(-1)?.outcome ?? null, at: p.job.stageAt.toISOString() },
    pr: closed && { number: closed.number, url: closed.url, closedBy: closed.by },
    spendUsd: p.spend.usd,
    keepSandboxUntil: new Date(p.job.stageAt.getTime() + p.policy.keptSandboxMs).toISOString(),
  };
}

export function briefOf(record: RetryRecord, n: AttemptNumber, key: string): RetryBrief {
  return {
    n,
    of: record.of,
    note: record.note,
    failure: failureText(record.failure),
    previousPr: record.pr,
    previousBranch: attemptBranch(key, record.of),
  };
}

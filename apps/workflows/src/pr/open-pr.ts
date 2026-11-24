import { AttemptNumber, JobId, TurnId } from "@factory/core";
import { type Db, loadPrHandoff, type PrResult, type PrSettled, recordPrResult } from "@factory/db";
import { driverHost, type DriverHostOptions } from "@factory/driver/host";
import { GitHubError, type PullRequests } from "@factory/github";
import type { SandboxClient } from "@factory/sandbox";
import { z } from "zod";

export const OpenPrInput = z.strictObject({ job: JobId, attempt: AttemptNumber, turn_id: TurnId, request_seq: z.number().int().positive().nullable() });
export type OpenPrInput = z.infer<typeof OpenPrInput>;

export const PR_CRASH_POINTS = ["after-changes", "after-push"] as const;
export type PrCrashPoint = (typeof PR_CRASH_POINTS)[number];

export interface PrDeps {
  db: Db;
  sandboxes: SandboxClient;
  driver: DriverHostOptions;
  /** null when no GitHub App is stored. */
  pullRequests: () => Promise<PullRequests | null>;
  crash: (point: PrCrashPoint) => void | Promise<void>;
  log: (msg: string, fields?: Record<string, unknown>) => void;
}

export type OpenPrRun = PrResult | { kind: "already"; settled: PrSettled };

/**
 * Idempotent without a table: a settled turn returns at once, and openOrUpdate dedupes the
 * commit by the change set's digest and the PR by the head branch.
 */
export async function openPr(deps: PrDeps, input: OpenPrInput): Promise<OpenPrRun> {
  const handoff = await loadPrHandoff(deps.db, { job: input.job, attempt: input.attempt, turn: input.turn_id, requestSeq: input.request_seq });
  if (handoff.settled) return { kind: "already", settled: handoff.settled };
  const settle = async (result: PrResult) => {
    deps.log("openPr settled", { turn: input.turn_id, result: result.kind, ...(result.kind === "failed" ? { reason: result.reason } : {}) });
    await recordPrResult(deps.db, handoff, result);
    return result;
  };
  if (handoff.mode === "scratch") return settle({ kind: "failed", reason: "scratch_workspace", detail: `the base ${handoff.base.sha} exists only in the sandbox` });

  const changes = await driverHost(deps.sandboxes, handoff.sandboxId, deps.driver).changes(handoff.turn, handoff.base.sha);
  await deps.crash("after-changes");
  if (changes.files.length === 0 && !changes.truncated) return settle({ kind: "empty" });

  const pulls = await deps.pullRequests();
  if (!pulls) return settle({ kind: "failed", reason: "no_github_app", detail: "create the App from GitHub App setup" });
  let outcome: Awaited<ReturnType<PullRequests["openOrUpdate"]>>;
  try {
    outcome = await pulls.openOrUpdate(handoff, changes, handoff.ownedHeads);
  } catch (error) {
    if (error instanceof GitHubError && error.status === 404 && error.path.endsWith("/installation")) {
      return settle({ kind: "failed", reason: "not_installed", detail: `install the App on ${handoff.repo}` });
    }
    throw error;
  }
  if (outcome.kind === "refused") return settle(outcome.reason === "empty" ? { kind: "empty" } : { kind: "failed", reason: outcome.reason, detail: outcome.detail });
  await deps.crash("after-push");
  return settle({ kind: "opened", number: outcome.number, url: outcome.url, headSha: outcome.headSha });
}

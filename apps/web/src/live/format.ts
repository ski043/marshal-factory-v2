import type { TurnOutcome, TurnState } from "@factory/core";
import type { StoredPrFailure } from "@factory/events";

export const formatUsd = (usd: number) => (usd < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(2)}`);

export const OUTCOME_TEXT: Record<TurnOutcome, string> = {
  done: "done",
  cancelled: "cancelled",
  failed_agent: "the agent failed",
  failed_lost: "the driver was lost",
  failed_start: "could not start",
  failed_protocol: "the driver's log broke protocol",
  failed_sandbox: "the sandbox is gone",
  stopped_deadline: "stopped at the deadline",
  failed_no_github_app: "no GitHub App is set up",
  failed_github_not_installed: "GitHub App not installed",
};

export function outcomeText(outcome: TurnOutcome, repo: string | null): string {
  if (outcome === "failed_github_not_installed" && repo) return `GitHub App not installed on ${repo}`;
  return OUTCOME_TEXT[outcome];
}

export const PR_FAILURE_TEXT: Record<StoredPrFailure, string> = {
  no_github_app: "No PR: no GitHub App is set up",
  not_installed: "No PR: the GitHub App is not installed on this repo",
  scratch_workspace: "No PR: the turn ran in a scratch workspace with no GitHub base",
  truncated: "No PR: the change set passed its size limits",
  workflow_files: "No PR: the change edits GitHub Actions workflows, which the factory's GitHub App may not push",
  github_files: "No PR: the change edits files under .github (workflows and the repo's GitHub config), which the factory never pushes",
  secret_in_changes: "No PR: the change or its PR text contains a secret the factory holds",
  head_unknown: "No PR: the branch has commits the factory did not make",
  open_failed: "No PR: opening it failed on every try",
  no_changes: "No PR: the turn changed no files",
};

/** The owner's next step for each reason. A reason Retry PR can fix says so; the others name what has to change first. */
export const PR_FAILURE_HINTS: Record<StoredPrFailure, string> = {
  no_github_app: "Create the GitHub App on the setup page, then retry the PR.",
  not_installed: "Install the GitHub App on this repo, then retry the PR.",
  head_unknown: "Someone else pushed to the factory branch. Remove their commits, then retry the PR.",
  open_failed: "GitHub or the sandbox failed on every try. Retry the PR.",
  scratch_workspace: "This job ran without a GitHub checkout, so there is no branch to open a PR from.",
  truncated: "The change set is too large to push. Ask the agent for a smaller change.",
  workflow_files: "The factory never pushes GitHub Actions workflows. Ask the agent to leave them out.",
  github_files: "The factory never pushes files under .github. Ask the agent to leave them out.",
  secret_in_changes: "Remove the secret from the change and the PR text before anything is pushed.",
  no_changes: "The agent finished without editing any file. Tell it what to change.",
};

export const STATE_TEXT: Record<TurnState, string> = { pending: "Starting", running: "Running", done: "Done", cancelled: "Cancelled", failed: "Failed" };

/** "12s", "3m 12s", "2h 5m", "3d 4h". */
export function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

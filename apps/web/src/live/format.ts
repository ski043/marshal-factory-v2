import type { FailureCause, HarnessId, TurnOutcome, TurnState } from "@factory/core";

export const formatUsd = (usd: number) => (usd < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(2)}`);

export const costText = (usd: number | null, harness: HarnessId, empty = "No cost yet") => (usd !== null ? formatUsd(usd) : harness === "claude" ? empty : "Cost unknown");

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
  failed_not_connected: "the harness is not connected; connect it on the Connect page",
  failed_setup: "the repository's setup failed",
  interrupted: "interrupted",
};

export function outcomeText(outcome: TurnOutcome, repo: string | null): string {
  if (outcome === "failed_github_not_installed" && repo) return `GitHub App not installed on ${repo}`;
  return OUTCOME_TEXT[outcome];
}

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

export const FAILURE_TEXT: Readonly<Record<FailureCause, string>> = {
  stop: "Stopped",
  closed: "PR closed on GitHub",
  turn_failed: "A turn failed",
  report: "The agent could not do the task",
  watchdog: "Given up by an older factory",
  reclaim: "Given up by an older factory",
};

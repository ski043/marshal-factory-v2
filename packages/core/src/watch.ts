import type { MergeMethod } from "./merge-decision";
import { type CheckReport, type ChecksAtHead, classifyChecks, missingPermissionText, type Readable } from "./pr-view";

/** The watch after a factory merge (contract §7, V1): 60 minutes, read once a minute or on a hint. */
export const WATCH = { windowMs: 60 * 60_000, pollMs: 60_000 } as const;

export const WATCH_ENDS = ["green", "expired", "red_preexisting", "reverted", "revert_failed"] as const;
export type WatchEnd = (typeof WATCH_ENDS)[number];

export interface MainObservation {
  sha: string;
  checks: Readable<ChecksAtHead>;
  /** Names still running here, which a failure classification does not list. */
  pending: string[];
  at: Date;
}

/**
 * A commit on main as the watch reads it. A cancelled run is no verdict (main's concurrency group cancels superseded
 * runs), so it is left out, and a name with no other run reads as not reported. No CI within the grace after the merge
 * reads pending.
 */
export function mainObservationOf(sha: string, report: Readable<Pick<CheckReport, "runs" | "statuses">>, mergedAt: Date, now: Date): MainObservation {
  if (report.kind !== "read") return { sha, checks: report, pending: [], at: now };
  const runs = report.value.runs.filter((run) => run.conclusion !== "cancelled");
  const pending = [...runs.filter((run) => run.status !== "completed").map((run) => run.name), ...report.value.statuses.statuses.filter((st) => st.state === "pending").map((st) => st.context)];
  return { sha, checks: { kind: "read", value: classifyChecks({ runs, statuses: report.value.statuses, required: null }, mergedAt, now) }, pending: [...new Set(pending)], at: now };
}

export interface WatchedMerge {
  sha: string;
  method: MergeMethod;
  /** main's head read just before the PUT; only a rebase needs it. */
  mainBefore: string | null;
  at: Date;
}

/**
 * The commit main pointed to before the merge. A squash commit's and a merge commit's first parent is old main. A rebase's
 * first parent is the previous rebased commit, so it compares main_before instead.
 */
export type ComparedCommit = { kind: "parent" } | { kind: "sha"; sha: string };

export function comparedCommitOf(m: Pick<WatchedMerge, "method" | "mainBefore">): ComparedCommit | null {
  if (m.method !== "rebase") return { kind: "parent" };
  return m.mainBefore ? { kind: "sha", sha: m.mainBefore } : null;
}

export type WatchVerdict =
  | { kind: "wait"; until: Date }
  | { kind: "end"; state: Extract<WatchEnd, "green" | "expired" | "red_preexisting">; detail: string }
  | { kind: "revert"; failed: string[] };

export const watchUntil = (m: Pick<WatchedMerge, "at">) => new Date(m.at.getTime() + WATCH.windowMs);

const failingNames = (checks: Readable<ChecksAtHead> | undefined) => (checks?.kind === "read" && checks.value.kind === "failure" ? [...new Set(checks.value.failed.map((f) => f.name))] : []);

/**
 * Pure. Only the merge commit is judged, never later commits on main. A failure counts against the merge only for check
 * names that did not also fail at the compared commit, so a main that was already red reverts nothing.
 */
export function decideWatch(m: Pick<WatchedMerge, "at">, main: MainObservation, compared: MainObservation | null, now: Date): WatchVerdict {
  const until = watchUntil(m);
  if (main.checks.kind === "missing_permission") return { kind: "end", state: "expired", detail: `${missingPermissionText(main.checks)}, so the factory cannot judge main and never reverts on a guess.` };
  const checks = main.checks.value;
  if (checks.kind === "success") return { kind: "end", state: "green", detail: `Main is green at ${main.sha.slice(0, 7)}: ${checks.names.join(", ") || "every check passed"}.` };
  if (checks.kind === "pending" || checks.kind === "none") {
    if (now < until) return { kind: "wait", until: new Date(Math.min(until.getTime(), now.getTime() + WATCH.pollMs)) };
    return { kind: "end", state: "expired", detail: checks.kind === "none" ? "No CI ran on main within the watch, so nothing is reverted." : "Main's checks did not finish within the watch." };
  }
  if (main.at >= until) return { kind: "end", state: "expired", detail: "Main was read red only after the watch ended, so nothing is reverted." };
  const failed = failingNames(main.checks);
  const before = new Set(failingNames(compared?.checks));
  const caused = failed.filter((name) => !before.has(name));
  if (compared && caused.length === 0) return { kind: "end", state: "red_preexisting", detail: `${failed.join(", ")} already failed at ${compared.sha.slice(0, 7)}, before this merge.` };
  // A name still running or unreadable at the compared commit may be failing there too: that is a guess, so wait.
  const settled = compared?.checks.kind === "read" && compared.checks.value.kind !== "pending" && !caused.some((name) => compared.pending.includes(name));
  if (!settled) {
    if (now < until) return { kind: "wait", until: new Date(Math.min(until.getTime(), now.getTime() + WATCH.pollMs)) };
    return { kind: "end", state: "expired", detail: "The commit before the merge never finished its checks within the watch, so nothing is reverted." };
  }
  return { kind: "revert", failed: caused };
}

import { z } from "zod";
import type { MergeAssessment } from "./assessment";
import { matchesAny } from "./globs";
import { missingPermissionText, type PrSnapshot } from "./pr-view";
import { RECIPE_PATH } from "./recipe";

export const AUTONOMY_LEVELS = ["off", "trial", "auto"] as const;
export const autonomySchema = z.enum(AUTONOMY_LEVELS);
export type Autonomy = z.infer<typeof autonomySchema>;

export const CHECKS_TIMEOUT_MS = 60 * 60_000;
/** How long a head with no check run and no status may wait for CI to start before it counts as having none. */
export const DEFAULT_NO_CI_GRACE_MS = 5 * 60_000;

export const MERGE_OUTCOMES = ["merge", "handover", "pending"] as const;
export const DECISION_OUTCOMES = [...MERGE_OUTCOMES, "would_merge"] as const;
export type DecisionOutcome = (typeof DECISION_OUTCOMES)[number];

export const MERGE_METHODS = ["squash", "merge", "rebase"] as const;
export type MergeMethod = (typeof MERGE_METHODS)[number];
export const MERGE_METHOD: MergeMethod = "squash";

export const FOREIGN_HEAD = "The branch has commits the factory did not make.";
export const NOT_FACTORY_PR = "The PR is not the factory's own PR against main.";
export const NO_CI = "No CI ran on this repo. A human must review.";
export const DRAFT = "The PR is a draft.";
const CHECKS_RUNNING = "Checks are still running on the latest commit.";
const MERGEABILITY_UNKNOWN = "GitHub is still checking whether the pull request merges cleanly.";
const WAITS: Readonly<Record<string, string>> = { [CHECKS_RUNNING]: "checks", [MERGEABILITY_UNKNOWN]: "GitHub's mergeability check" };
const BUGBOT = "Bugbot";
export const BUGBOT_RUNNING = "Bugbot has not finished reviewing the latest commit, and the repo requires its review.";
export const BUGBOT_STARTING = "Bugbot has not started on the latest commit yet, and the repo requires its review.";
export const BUGBOT_ABSENT = "Bugbot has not run on this PR, and the repo requires its review.";
const bugbotFailed = (conclusion: string) => `Bugbot's run ended ${conclusion}, and the repo requires its review.`;

export const refusedReason = (detail: string) => `The factory's merge was refused: ${detail}`;

const TRUSTED = [".github/**", RECIPE_PATH];

export interface MergeInput {
  pr: Pick<PrSnapshot, "headSha" | "draft" | "mergeable" | "checks" | "bugbot" | "baseRef" | "author" | "reviews" | "files" | "filesTruncated">;
  headOwned: boolean;
  assessment: MergeAssessment | null;
  limits: readonly string[];
  refused: string | null;
  autonomy: Autonomy;
  requireBugbot: boolean;
  waitedMs: number;
}

export interface MergeVerdict {
  outcome: DecisionOutcome;
  blockers: string[];
  reasons: string[];
  waitingOn: string[];
}

export function standingChangesRequested(reviews: PrSnapshot["reviews"]): string[] {
  const latest = new Map<string, string>();
  for (const r of reviews) if (r.human && !r.by.endsWith("[bot]") && r.state !== "commented") latest.set(r.by, r.state);
  return [...latest].filter(([, state]) => state === "changes_requested").map(([by]) => by);
}

export function trustEditsOf(files: readonly { path: string }[]): string[] {
  const hits = files.map((f) => f.path).filter((path) => matchesAny(path, TRUSTED));
  if (hits.length === 0) return [];
  return [`The pull request edits what the checks trust: ${hits.slice(0, 3).join(", ")}${hits.length > 3 ? ` and ${hits.length - 3} more` : ""}.`];
}

export function factBlockers(input: Pick<MergeInput, "pr" | "headOwned">): string[] {
  const { pr } = input;
  const blockers: string[] = [];
  if (!input.headOwned) blockers.push(FOREIGN_HEAD);
  if (pr.baseRef !== "main" || !pr.author.endsWith("[bot]")) blockers.push(NOT_FACTORY_PR);
  if (pr.mergeable === "conflicting") blockers.push("The pull request conflicts with its base branch.");
  if (pr.mergeable === "unknown") blockers.push(MERGEABILITY_UNKNOWN);
  if (pr.checks.kind === "missing_permission") blockers.push(`${missingPermissionText(pr.checks)}.`);
  else if (pr.checks.value.kind === "failure") blockers.push("A check failed on the latest commit.");
  else if (pr.checks.value.kind === "pending") blockers.push(CHECKS_RUNNING);
  const changes = standingChangesRequested(pr.reviews);
  if (changes.length > 0) blockers.push(`A reviewer requested changes: ${changes.join(", ")}.`);
  blockers.push(...trustEditsOf(pr.files));
  return blockers;
}

function agentReasons({ assessment }: Pick<MergeInput, "assessment">): string[] {
  if (!assessment) return ["The agent didn't report an assessment."];
  if (assessment.recommendation === "merge" && assessment.confidence.confident) return [];
  return [`The agent isn't confident: ${assessment.confidence.reason ?? "it recommends handing over."}`];
}

type BugbotDemand = { kind: "met" } | { kind: "wait"; reason: string } | { kind: "unmet"; reason: string };

/** A required Bugbot review binds the factory's own merge only. It is never a fact blocker, so the owner's Merge stays offered. */
function bugbotDemand({ pr, requireBugbot, waitedMs }: Pick<MergeInput, "pr" | "requireBugbot" | "waitedMs">): BugbotDemand {
  if (!requireBugbot) return { kind: "met" };
  switch (pr.bugbot.state) {
    case "reviewed":
      return { kind: "met" };
    case "failed":
      return { kind: "unmet", reason: bugbotFailed(pr.bugbot.conclusion) };
    case "pending":
      return { kind: "wait", reason: BUGBOT_RUNNING };
    case "absent":
      return waitedMs < DEFAULT_NO_CI_GRACE_MS ? { kind: "wait", reason: BUGBOT_STARTING } : { kind: "unmet", reason: BUGBOT_ABSENT };
  }
}

const bugbotWait = (input: MergeInput): string[] => {
  const bugbot = bugbotDemand(input);
  return bugbot.kind === "wait" ? [bugbot.reason] : [];
};

export function policyReasons(input: MergeInput): string[] {
  const bugbot = bugbotDemand(input);
  // First, because the inbox row shows one reason beside the owner's Merge.
  const reasons: string[] = bugbot.kind === "unmet" ? [bugbot.reason] : [];
  if (input.pr.checks.kind === "read" && input.pr.checks.value.kind === "none") reasons.push(NO_CI);
  reasons.push(...agentReasons(input));
  if (input.pr.draft) reasons.push(DRAFT);
  if (input.pr.files.some((f) => f.path === "package.json")) reasons.push("The pull request edits package.json, and the factory did not compare its check scripts.");
  if (input.pr.filesTruncated) reasons.push("The PR changes more files than the factory read, so it could not check them all.");
  reasons.push(...input.limits);
  if (input.refused) reasons.push(input.refused);
  if (input.autonomy === "off") reasons.push("Autonomy is off, so the factory does not merge on its own.");
  return [...new Set(reasons)];
}

export function decideMerge(input: MergeInput): MergeVerdict {
  const blockers = factBlockers(input);
  const policy = policyReasons(input);
  const held = bugbotWait(input);
  const reasons = [...held, ...policy];
  const blockerWaits = blockers.flatMap((b) => WAITS[b] ?? []);
  const waitingOn = [...blockerWaits, ...(held.length > 0 ? [BUGBOT] : [])];
  if (policy.length > 0 || blockers.length > blockerWaits.length) return { outcome: "handover", blockers, reasons, waitingOn };
  if (waitingOn.length > 0) {
    if (input.waitedMs < CHECKS_TIMEOUT_MS) return { outcome: "pending", blockers, reasons, waitingOn };
    const late = `${waitingOn.join(", ")} didn't finish within ${CHECKS_TIMEOUT_MS / 60_000} minutes.`;
    return { outcome: "handover", blockers, reasons: [late.charAt(0).toUpperCase() + late.slice(1)], waitingOn };
  }
  return { outcome: input.autonomy === "auto" ? "merge" : "would_merge", blockers, reasons, waitingOn };
}

export function mergeGate(input: MergeInput, via: "auto" | "owner"): string[] {
  const blockers = factBlockers(input);
  if (via === "owner") return blockers;
  const capped = input.autonomy === "auto" ? [] : [`The factory may not merge on its own while autonomy is ${input.autonomy}.`];
  return [...blockers, ...bugbotWait(input), ...policyReasons(input), ...capped];
}

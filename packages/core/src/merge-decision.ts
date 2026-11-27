import { z } from "zod";
import type { MergeAssessment } from "./assessment";
import { matchesAny } from "./globs";
import { missingPermissionText, type PrSnapshot } from "./pr-view";
import { RECIPE_PATH } from "./recipe";

export const AUTONOMY_LEVELS = ["off", "trial", "auto"] as const;
export const autonomySchema = z.enum(AUTONOMY_LEVELS);
export type Autonomy = z.infer<typeof autonomySchema>;

/** FACTORY_AUTONOMY, default auto (settled); the cap below still holds it at trial. */
export const factoryAutonomy = (env: Record<string, string | undefined>): Autonomy => autonomySchema.catch("auto").parse(env.FACTORY_AUTONOMY);

/** The factory may not merge on its own until P2-17 proves an installation token can call revertPullRequest. P2-17 deletes this cap. */
export const MERGE_AUTONOMY_CAP: Autonomy = "trial";

/** The lower of the configured level and the cap. */
export const effectiveAutonomy = (configured: Autonomy): Autonomy => (AUTONOMY_LEVELS.indexOf(configured) <= AUTONOMY_LEVELS.indexOf(MERGE_AUTONOMY_CAP) ? configured : MERGE_AUTONOMY_CAP);

export const CHECKS_TIMEOUT_MS = 60 * 60_000;
/** How long a head with no check run and no status may wait for CI to start before it counts as having none. */
export const DEFAULT_NO_CI_GRACE_MS = 5 * 60_000;

export const MERGE_OUTCOMES = ["merge", "handover", "pending"] as const;
/** `would_merge` is what trial records for a merge: recorded, never performed. */
export const DECISION_OUTCOMES = [...MERGE_OUTCOMES, "would_merge"] as const;
export type DecisionOutcome = (typeof DECISION_OUTCOMES)[number];

export const MERGE_METHODS = ["squash", "merge", "rebase"] as const;
export type MergeMethod = (typeof MERGE_METHODS)[number];
/** The demo repo allows all three (PROVEN). Reading the repo's allowed methods would cost a read the run's budget does not have. */
export const MERGE_METHOD: MergeMethod = "squash";

export const FOREIGN_HEAD = "The branch has commits the factory did not make.";
export const NOT_FACTORY_PR = "The PR is not the factory's own PR against main.";
export const NO_CI = "No CI ran on this repo. A human must review.";
export const DRAFT = "The PR is a draft.";
const CHECKS_RUNNING = "Checks are still running on the latest commit.";
const MERGEABILITY_UNKNOWN = "GitHub is still checking whether the pull request merges cleanly.";
const WAITS: Readonly<Record<string, string>> = { [CHECKS_RUNNING]: "checks", [MERGEABILITY_UNKNOWN]: "GitHub's mergeability check" };

export const refusedReason = (detail: string) => `The factory's merge was refused: ${detail}`;

const TRUSTED = [".github/**", RECIPE_PATH];

export interface MergeInput {
  pr: Pick<PrSnapshot, "headSha" | "draft" | "mergeable" | "checks" | "baseRef" | "reviews" | "files" | "filesTruncated">;
  /** The head is one the attempt pushed (pr.pushing or pr.opened). The PR number is the job's own pr.opened, so the App authored it. */
  headOwned: boolean;
  /** pr.requested's assessment of the turn that pushed the head; null when it reported none. */
  assessment: MergeAssessment | null;
  /** Round, turn and spend limits and the PR loops' give-ups at this head. */
  limits: readonly string[];
  /** Why the factory's own merge of this head came back blocked or refused. */
  refused: string | null;
  autonomy: Autonomy;
  /** Since the head was first seen, so the checks timeout runs from the push. */
  waitedMs: number;
}

export interface MergeVerdict {
  outcome: DecisionOutcome;
  /** Facts that make any merge of this head wrong: the owner's Merge is offered only when this is empty. */
  blockers: string[];
  /** Why the factory may not merge on its own: the owner's Merge overrules every one. */
  reasons: string[];
  waitingOn: string[];
}

/** Human reviewers whose latest review that is not a comment asks for changes. */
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
  if (pr.baseRef !== "main") blockers.push(NOT_FACTORY_PR);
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

export function policyReasons(input: MergeInput): string[] {
  const reasons: string[] = [];
  if (input.pr.checks.kind === "read" && input.pr.checks.value.kind === "none") reasons.push(NO_CI);
  reasons.push(...agentReasons(input));
  if (input.pr.draft) reasons.push(DRAFT);
  if (input.pr.filesTruncated) reasons.push("The PR changes more files than the factory read, so it could not check them all.");
  reasons.push(...input.limits);
  if (input.refused) reasons.push(input.refused);
  if (effectiveAutonomy(input.autonomy) === "off") reasons.push("Autonomy is off, so the factory does not merge on its own.");
  return [...new Set(reasons)];
}

export function decideMerge(input: MergeInput): MergeVerdict {
  const blockers = factBlockers(input);
  const reasons = policyReasons(input);
  const waitingOn = blockers.flatMap((b) => WAITS[b] ?? []);
  if (reasons.length > 0 || blockers.length > waitingOn.length) return { outcome: "handover", blockers, reasons, waitingOn };
  if (waitingOn.length > 0) {
    if (input.waitedMs < CHECKS_TIMEOUT_MS) return { outcome: "pending", blockers, reasons, waitingOn };
    const late = `${waitingOn.join(", ")} didn't finish within ${CHECKS_TIMEOUT_MS / 60_000} minutes.`;
    return { outcome: "handover", blockers, reasons: [late.charAt(0).toUpperCase() + late.slice(1)], waitingOn };
  }
  return { outcome: effectiveAutonomy(input.autonomy) === "auto" ? "merge" : "would_merge", blockers, reasons, waitingOn };
}

/**
 * What stops a merge at the moment of the PUT, from a read taken right before it. An owner's merge needs only the fact
 * blockers empty; the factory's own needs the policy reasons empty too, and an effective autonomy of auto.
 */
export function mergeGate(input: MergeInput, via: "auto" | "owner"): string[] {
  const blockers = factBlockers(input);
  if (via === "owner") return blockers;
  const capped = effectiveAutonomy(input.autonomy) === "auto" ? [] : [`The factory may not merge on its own while autonomy is ${effectiveAutonomy(input.autonomy)}.`];
  return [...blockers, ...policyReasons(input), ...capped];
}

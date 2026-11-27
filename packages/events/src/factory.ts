// Adapted from render-examples/software-factory (MIT, © 2026 Render Services, Inc.), app/events/catalog.ts@21ce196
import { ANSWER_TEXT_MAX, AttemptNumber, CONTROL_KINDS, PrSnapshot, ControlId, JobId, MESSAGE_TEXT_MAX, QuestionId, RepoFullName, SandboxId, SnapshotId, Stage, StoredCause, TURN_KINDS, TurnCause, TurnId, TurnKind, TurnOutcome, turnPrompt } from "@factory/core";
import { z } from "zod";
import { defineEvent } from "./define";
import { ID_MAX, TEXT_MAX, TITLE_MAX } from "./limits";

const name = z.string().min(1).max(100);
const id = z.string().min(1).max(ID_MAX);

export const HttpsUrl = z.url({ protocol: /^https$/ }).max(500);

/** A job enters the factory, at queued. Its stream is `job:<id>`. Claims stored before P2-1 carry no task. */
export const jobClaimed = defineEvent(
  "job",
  "job.claimed",
  1,
  z.strictObject({ key: z.string().min(1).max(64), title: z.string().min(1).max(500), repo: RepoFullName, task: z.string().min(1).max(TEXT_MAX).optional() }),
);

/** A stage move decideStage applied. `move_id` is the move's own id, which decideStage dedupes on. */
export const jobStageChanged = defineEvent(
  "job",
  "job.stage_changed",
  1,
  z.strictObject({ from: Stage, to: Stage, cause: StoredCause, move_id: id, at: z.iso.datetime({ offset: true }) }),
);

export const jobStageRefused = defineEvent(
  "job",
  "job.stage_refused",
  1,
  z.strictObject({ from: Stage, to: Stage, cause: StoredCause, move_id: id, reason: z.string().max(TITLE_MAX) }),
);

/** An attempt at a job starts. Its stream, `attempt:<job>#<n>`, names the attempt. */
export const attemptStarted = defineEvent("attempt", "attempt.started", 1, z.strictObject({}));

export const DELIVERY_JOBS_MAX = 500;

/** A webhook delivery or source event the factory received, and what it decided. */
export const deliveryRecorded = defineEvent(
  "delivery",
  "delivery.recorded",
  1,
  z.strictObject({
    event: name,
    verdict: z.string().min(1).max(200),
    job: JobId.optional(),
    jobs: z.array(JobId).max(DELIVERY_JOBS_MAX).optional(),
    ms: z.number().int().nonnegative().optional(),
    review_state: name.optional(),
  }),
);

const sha = z.string().regex(/^[0-9a-f]{40}$/, "expected a 40-character commit sha");
const sandboxName = z.string().min(1).max(64);
const runId = id;
const count = z.number().int().nonnegative();

export const TASK_MAX = TEXT_MAX - Math.max(...TURN_KINDS.map((kind) => turnPrompt(kind, "").length));

export const turnRequested = defineEvent(
  "attempt",
  "turn.requested",
  1,
  z.strictObject({
    turn_id: TurnId,
    n: z.number().int().positive(),
    kind: TurnKind,
    prompt: z.string().min(1).max(TEXT_MAX),
    model: id.nullable(),
    cause: TurnCause.optional(),
    resume: z.strictObject({ session_id: id }).nullable().optional(),
  }),
);

export const turnDispatched = defineEvent("attempt", "turn.dispatched", 1, z.strictObject({ turn_id: TurnId, generation: z.number().int().positive(), run_id: runId }));

export const sandboxReserved = defineEvent("attempt", "sandbox.reserved", 1, z.strictObject({ name: sandboxName }));

export const sandboxAttached = defineEvent("attempt", "sandbox.attached", 1, z.strictObject({ name: sandboxName, sandbox_id: SandboxId, snapshot_id: SnapshotId }));

export const workspacePrepared = defineEvent(
  "attempt",
  "workspace.prepared",
  1,
  z.strictObject({ path: z.string().min(1).max(300), base_sha: sha, mode: z.enum(["scratch", "clone"]) }),
);

export const baseRefreshed = defineEvent("attempt", "base.refreshed", 1, z.strictObject({ turn_id: TurnId, base_sha: sha }));

export const turnStarted = defineEvent(
  "attempt",
  "turn.started",
  1,
  z.strictObject({ turn_id: TurnId, run_id: runId, sandbox_id: SandboxId, deadline: z.iso.datetime({ offset: true }) }),
);

export const turnEnded = defineEvent(
  "attempt",
  "turn.ended",
  1,
  z.strictObject({ turn_id: TurnId, outcome: TurnOutcome, last_seq: count, cost_usd: z.number().nonnegative().nullable() }),
);

export const prDispatched = defineEvent(
  "attempt",
  "pr.dispatched",
  1,
  z.strictObject({ turn_id: TurnId, request_seq: z.number().int().positive().nullable(), run_id: runId, generation: z.number().int().min(2).optional() }),
);

export const PR_FAILURES = ["no_github_app", "not_installed", "scratch_workspace", "truncated", "github_files", "secret_in_changes", "head_unknown", "open_failed", "no_changes", "pr_gone", "base_not_merged", "unresolved_markers", "base_changes_workflows"] as const;
export type PrFailure = (typeof PR_FAILURES)[number];
export const PR_FAILURE_RETRIABLE = {
  no_github_app: true,
  not_installed: true,
  head_unknown: true,
  open_failed: true,
  scratch_workspace: false,
  truncated: false,
  github_files: false,
  secret_in_changes: false,
  no_changes: false,
  pr_gone: false,
  base_not_merged: false,
  unresolved_markers: false,
  base_changes_workflows: false,
} as const satisfies Record<PrFailure, boolean>;
/** Reasons no build writes any more, which stored rows still carry. */
export const RETIRED_PR_FAILURES = ["workflow_files"] as const;
export const StoredPrFailure = z.enum([...PR_FAILURES, ...RETIRED_PR_FAILURES]);
export type StoredPrFailure = z.infer<typeof StoredPrFailure>;
export const isRetriablePrFailure = (reason: StoredPrFailure) => reason !== "workflow_files" && PR_FAILURE_RETRIABLE[reason];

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
  pr_gone: "No push: the job's PR was merged or closed on GitHub",
  base_not_merged: "No push: the branch does not contain the main the factory fetched, so the push would undo main's new commits",
  unresolved_markers: "No push: the change still holds conflict markers",
  base_changes_workflows: "No push: main changed .github/workflows since this PR's base, and the App cannot push a merge of it",
};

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
  pr_gone: "The factory settles the job from the PR's state on GitHub: Merged, or Closed on GitHub.",
  base_not_merged: "Ask the agent to run git merge origin/main, resolve the conflicts and commit the merge.",
  unresolved_markers: "Ask the agent to resolve every conflict and remove the <<<<<<< and >>>>>>> lines.",
  base_changes_workflows: "Merge main into the branch yourself, or grant the App Workflows write.",
};

export const prFailureQuestion = (reason: StoredPrFailure, detail: string): string | null =>
  isRetriablePrFailure(reason) || reason === "pr_gone" ? null : `${PR_FAILURE_TEXT[reason]} (${detail}). ${PR_FAILURE_HINTS[reason]}`;

export const prOpened = defineEvent(
  "attempt",
  "pr.opened",
  1,
  z.strictObject({ turn_id: TurnId, number: z.number().int().positive(), url: HttpsUrl, head_sha: sha }),
);

export const prPushing = defineEvent("attempt", "pr.pushing", 1, z.strictObject({ turn_id: TurnId, head_sha: sha, base_sha: sha.optional() }));

export const prFailed = defineEvent("attempt", "pr.failed", 1, z.strictObject({ turn_id: TurnId, reason: StoredPrFailure, detail: z.string().max(TITLE_MAX) }));

export const answerRecorded = defineEvent(
  "job",
  "answer.recorded",
  1,
  z
    .strictObject({ question_id: QuestionId, option: z.number().int().min(0).max(2).nullable(), text: z.string().max(ANSWER_TEXT_MAX), by: name, request_id: z.uuid() })
    .refine((a) => a.option !== null || a.text.trim() !== "", "an answer needs an option or text"),
);

export const prRetryRequested = defineEvent("job", "pr_retry.requested", 1, z.strictObject({ turn_id: TurnId, by: name, request_id: id }));

export const sandboxReleased = defineEvent("job", "sandbox.released", 1, z.strictObject({ attempt: AttemptNumber, sandbox_id: SandboxId }));

/**
 * An owner's steer, interrupt or stop, or the reactor's own stop for a PR closed on GitHub. Keys: steer and interrupt
 * `control:<job>:<request_id>`, stop `control-stop:<job>` (one stop per job, ever). A PR-closed stop carries an interrupt
 * id, because the driver takes a cancel only from an interrupt id and that turn must end interrupted, not cancelled.
 */
export const controlRequested = defineEvent(
  "job",
  "control.requested",
  1,
  z.strictObject({
    control_id: ControlId,
    kind: z.enum(CONTROL_KINDS),
    text: z.string().min(1).max(MESSAGE_TEXT_MAX).nullable(),
    reason: z.enum(["owner", "pr_closed"]),
    by: name,
    request_id: z.uuid().nullable(),
  }),
);

/** The control file is in the turn's control directory. Key `control-delivered:<job>:<control_id>:<turn>`. */
export const controlDelivered = defineEvent("job", "control.delivered", 1, z.strictObject({ control_id: ControlId, turn_id: TurnId }));

/** A control that has nothing left to act on. Key `control-settled:<job>:<control_id>`. */
export const controlSettled = defineEvent("job", "control.settled", 1, z.strictObject({ control_id: ControlId, result: z.enum(["no_turn", "superseded_by_stop", "superseded_by_interrupt"]) }));

/**
 * A read of the attempt's PR whose fingerprint differs from the last one recorded (contract §5.1). `head_owned`: the head is one
 * the attempt pushed, so the board can name a foreign push without the attempt stream. Key
 * `pr-observed:<job>#<attempt>:<job stream version>:<fingerprint>`, fenced on the job stream head the reactor read.
 */
export const prObserved = defineEvent(
  "job",
  "pr.observed",
  1,
  z.strictObject({ attempt: AttemptNumber, fingerprint: z.string().regex(/^[0-9a-f]{16}$/), head_owned: z.boolean(), observation: PrSnapshot }),
);

/** The attempt's PR was merged. `via: "human"` is a merge on GitHub the reactor observed (§5.6). Key `merge-recorded:<job>#<attempt>`. */
export const mergeRecorded = defineEvent(
  "job",
  "merge.recorded",
  1,
  z.strictObject({ attempt: AttemptNumber, number: z.number().int().positive(), sha: sha.nullable(), via: z.enum(["human", "factory"]), by: name.nullable() }),
);

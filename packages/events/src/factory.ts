// Adapted from render-examples/software-factory (MIT, © 2026 Render Services, Inc.), app/events/catalog.ts@21ce196
import { ANSWER_TEXT_MAX, AttemptNumber, JobId, QuestionId, RepoFullName, SandboxId, SnapshotId, Stage, StoredCause, TURN_KINDS, TurnCause, TurnId, TurnKind, TurnOutcome, turnPrompt } from "@factory/core";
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

/** A webhook delivery or source event the factory received, and what it decided. */
export const deliveryRecorded = defineEvent(
  "delivery",
  "delivery.recorded",
  1,
  z.strictObject({ event: name, verdict: z.string().min(1).max(200), job: JobId.optional() }),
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

export const PR_FAILURES = ["no_github_app", "not_installed", "scratch_workspace", "truncated", "github_files", "secret_in_changes", "head_unknown", "open_failed", "no_changes"] as const;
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
};

/** The factory's own question after a PR result a retry cannot fix; null when Retry PR is the way on. */
export const prFailureQuestion = (reason: StoredPrFailure, detail: string): string | null =>
  isRetriablePrFailure(reason) ? null : `${PR_FAILURE_TEXT[reason]} (${detail}). ${PR_FAILURE_HINTS[reason]}`;

export const prOpened = defineEvent(
  "attempt",
  "pr.opened",
  1,
  z.strictObject({ turn_id: TurnId, number: z.number().int().positive(), url: HttpsUrl, head_sha: sha }),
);

export const prPushing = defineEvent("attempt", "pr.pushing", 1, z.strictObject({ turn_id: TurnId, head_sha: sha }));

export const prFailed = defineEvent("attempt", "pr.failed", 1, z.strictObject({ turn_id: TurnId, reason: StoredPrFailure, detail: z.string().max(TITLE_MAX) }));

/** The owner's answer to the job's open question. Keyed answer:<job>:<question_id>, so a question takes one answer, ever. */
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

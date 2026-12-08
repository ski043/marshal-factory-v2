import { jobId, type JobId, type RepoFullName, sourceOf } from "./ids";
import { CHECKS, DEFAULT_WARM_KEY, parseRecipe, type Recipe, RECIPE_PATH, type RecipeHash } from "./recipe";
import { MAX_ATTEMPTS } from "./retry";
import type { Stage } from "./stages";

/** An onboarding job writes a repo's first recipe; every other job is work. */
export type JobPurpose = "work" | "onboarding";

export const purposeOf = (job: JobId): JobPurpose => (sourceOf(job) === "onboarding" ? "onboarding" : "work");

const GENERATION = /#(\d+)$/;

/** Generation 1's external id is `<repo>`, a later one's `<repo>#<g>`. */
const externalIdOf = (repo: RepoFullName, generation: number) => (generation === 1 ? repo : `${repo}#${generation}`);

export function generationOf(job: JobId): number {
  const match = GENERATION.exec(job);
  return match ? Number(match[1]) : 1;
}

export const onboardingJobId = (repo: RepoFullName, generation: number): JobId => jobId("onboarding", externalIdOf(repo, generation));

export interface OnboardingDraft {
  externalId: string;
  task: string;
}

/**
 * The onboarding job a read that found no recipe asks for. Every read converges on the current generation's id, so a
 * retried read claims the same job. A new generation starts only once the previous one merged, and only for a read that
 * resolved main after that merge was recorded: an older read still sees main from before the recipe landed. Null for
 * such a stale read.
 */
export function onboardingDraft(repo: RepoFullName, lastMerged: { generation: number; mergedAt: Date } | null, readAt: Date): OnboardingDraft | null {
  if (lastMerged && readAt.getTime() <= lastMerged.mergedAt.getTime()) return null;
  return { externalId: externalIdOf(repo, lastMerged ? lastMerged.generation + 1 : 1), task: onboardingTask(repo) };
}

/** Typed as a Recipe, so a schema change that breaks the prompt's example fails typecheck. */
export const ONBOARDING_EXAMPLE: Recipe = {
  runtimes: { node: "22" },
  system: ["libpq-dev"],
  setup: ["npm ci"],
  checks: { test: "npm test", lint: "npm run lint", typecheck: "npx tsc --noEmit", build: "npm run build" },
  env: [{ name: "DATABASE_URL", purpose: "The tests connect to Postgres.", required: true }],
};

export const ONBOARDING_TASK_MAX = 3_500;

export function onboardingTask(repo: RepoFullName): string {
  return [
    `Add the factory recipe to ${repo}`,
    "",
    `Write ${RECIPE_PATH}, the recipe the factory runs in every sandbox before an agent works on this repo. Change nothing else: the factory opens a pull request only when ${RECIPE_PATH} is the one file you add.`,
    "",
    "1. Inspect the repo: lockfiles, package.json scripts or the equivalent, the CI workflows under .github (read them, never edit them), README, CONTRIBUTING, .env.example and any Dockerfile. Find how a developer installs dependencies and runs the tests, the linter, the type checker and the build.",
    "2. Write the recipe. It is JSON with these keys and no others:",
    "   - runtimes: optional. node, bun or python, each pinned as a version number such as 22 or 3.12.",
    "   - system: optional. apt package names the setup needs.",
    "   - setup: required. Shell commands that install dependencies, in order. An empty list is allowed.",
    `   - checks: required. Each of ${CHECKS.join(", ")} is optional and is one shell command. Name only checks that pass on main.`,
    "   - env: optional. Environment variables setup or checks need, as { name, purpose, required }. Never write a value, and never read or write .env files: the owner saves values on the dashboard.",
    "   - hosts: optional. Extra lowercase domains setup or checks must reach, such as a private registry. No scheme, port, wildcard or IP address.",
    `   - warmKey: optional. Globs of the files whose change makes the factory rebuild its warm snapshot. Leave it out when the lockfiles cover it; the default is ${DEFAULT_WARM_KEY.slice(0, 3).join(", ")} and the other common lockfiles.`,
    "3. Prove it: run every setup command and every check in this sandbox. Keep only commands that pass. In the pull request body, list what you left out and why.",
    "",
    "An example for a Node project:",
    JSON.stringify(ONBOARDING_EXAMPLE, null, 2),
    "",
    `request_pr refuses a ${RECIPE_PATH} that is not a valid recipe and says why. Fix the file and call request_pr again.`,
  ].join("\n");
}

type ChangedFile = { path: string; contentBase64: string } | { path: string; deleted: true };

const decoded = (base64: string) => new TextDecoder().decode(Uint8Array.from(atob(base64), (char) => char.charCodeAt(0)));

/**
 * Why the factory refuses to open a pull request from this change set, or null. Any change that writes RECIPE_PATH must
 * write a valid recipe. An onboarding change must write RECIPE_PATH and nothing else.
 */
export function recipeChangeProblem(files: readonly ChangedFile[], purpose: JobPurpose): string | null {
  const recipe = files.find((file) => file.path === RECIPE_PATH);
  if (purpose === "onboarding") {
    if (!recipe || "deleted" in recipe) return `The onboarding change does not add ${RECIPE_PATH}.`;
    const others = files.filter((file) => file !== recipe).map((file) => file.path);
    if (others.length > 0) return `The onboarding change may only add ${RECIPE_PATH}, and it also changes ${others.slice(0, 3).join(", ")}${others.length > 3 ? ` and ${others.length - 3} more` : ""}.`;
  }
  if (!recipe || "deleted" in recipe) return null;
  const parsed = parseRecipe(decoded(recipe.contentBase64));
  return parsed.ok ? null : parsed.error;
}

/** The latest read of a repo's recipe on main, as the /repos page holds it. */
export interface RecipeReadView {
  hash: RecipeHash | null;
  error: string | null;
  readAt: Date;
}

/** The repo's newest onboarding job. */
export interface OnboardingJobView {
  id: JobId;
  stage: Stage;
  stageAt: Date;
  attempt: number;
  pr: { number: number; url: string } | null;
}

export type OnboardingState =
  | { kind: "unread" }
  | { kind: "ready"; hash: RecipeHash }
  | { kind: "invalid"; error: string; kept: RecipeHash | null }
  | { kind: "needs_recipe" }
  | { kind: "writing"; job: JobId }
  | { kind: "pr_open"; job: JobId; pr: { number: number; url: string } }
  | { kind: "landing"; job: JobId }
  | { kind: "failed"; job: JobId; attempt: number; canRetry: boolean };

/**
 * Main's recipe wins over any job: a valid one is ready and an invalid one is the owner's to fix. With no recipe, the
 * newest onboarding job tells how far it got. A merged job is landing until main is read again after the merge.
 */
export function onboardingStateOf(read: RecipeReadView | null, job: OnboardingJobView | null): OnboardingState {
  if (!read) return { kind: "unread" };
  if (read.error !== null) return { kind: "invalid", error: read.error, kept: read.hash };
  if (read.hash !== null) return { kind: "ready", hash: read.hash };
  if (!job) return { kind: "needs_recipe" };
  if (job.stage === "merged") return read.readAt.getTime() <= job.stageAt.getTime() ? { kind: "landing", job: job.id } : { kind: "needs_recipe" };
  if (job.stage === "failed") return { kind: "failed", job: job.id, attempt: job.attempt, canRetry: job.attempt < MAX_ATTEMPTS };
  return job.pr ? { kind: "pr_open", job: job.id, pr: job.pr } : { kind: "writing", job: job.id };
}

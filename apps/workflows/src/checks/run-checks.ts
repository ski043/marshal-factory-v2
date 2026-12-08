import {
  AttemptNumber,
  CHECK_STOPPED_EXITS,
  type CheckRunner,
  checkScript,
  CHECKS_ERROR_MAX,
  type EvidenceCheck,
  JobId,
  outputTail,
  planChecks,
  type Recipe,
  recipeEgress,
  runChecks as runPlannedChecks,
  type SandboxId,
  SHA,
  secretsFile,
  type TaskAttempt,
} from "@factory/core";
import { type ChecksEvidence, type ChecksRef, type ChecksTarget, checksSandboxNameOf, loadChecksTarget, loadPinnedRecipe, type RepoSecret, recordChecksFact, type SetupResult } from "@factory/db";
import { z } from "zod";
import { classify, Refused } from "../failure";
import { createFromReadySnapshot, type WarmFor } from "../snapshot-sandbox";
import { withHosts } from "../turn/connection";
import type { TurnDeps } from "../turn/deps";
import { ALIVE, type CheckoutDeps, checkoutCommit, checkoutState } from "../turn/ensure-sandbox";
import { recipeSecrets, type SetupDeps, setupFiles, setupWorkspace } from "../turn/setup-workspace";

export const RunChecksInput = z.strictObject({ job: JobId, attempt: AttemptNumber, sha: z.string().regex(SHA) });
export type RunChecksInput = z.infer<typeof RunChecksInput>;

export type ChecksCrashPoint = "after-create" | "after-setup-launch" | "after-checks";

export type ChecksDeps = Omit<SetupDeps, "crash"> &
  CheckoutDeps &
  Pick<TurnDeps, "groupId" | "provisionHash" | "networkPolicy"> & { crash: (point: ChecksCrashPoint) => void | Promise<void> };

export type ChecksResult = { kind: "already" } | { kind: "recorded" | "lost_race"; passed: number; failed: number; error: string | null };

const IDLE_TIMEOUT_SECONDS = 900;
/** Long enough for every attempt of the run; the run terminates it sooner, and the sweep after this. */
const CHECKS_SANDBOX_TIMEOUT_SECONDS = 6 * 3_600;
/** How long an exec waits past a check's own time limit for `timeout` to stop it. */
const EXEC_GRACE_MS = 60_000;

/**
 * The pinned recipe's checks at one head of an attempt, in a sandbox of their own: the commit is checked out fresh,
 * setup runs with the repo's secrets, then each check, and checks.finished records what they did. The commands come from
 * the recipe pinned on main, never the PR's copy. The sandbox is named from the input, so a run that died is found again
 * by its retry, and every path that returns or throws terminates it.
 */
export async function runChecks(deps: ChecksDeps, ref: RunChecksInput, run: TaskAttempt): Promise<ChecksResult> {
  const target = await loadChecksTarget(deps.db, ref);
  const name = checksSandboxNameOf(ref.job, ref.attempt, ref.sha);
  try {
    if (target.finished) return { kind: "already" };
    // The reactor records the start only after it starts this run, so the run records it first: a head's result then always
    // follows its own start in the log, which is what tells a superseded head's late result from the current one.
    await recordChecksFact(deps.db, ref, { kind: "started", runId: run.runId });
    const evidence = await evidenceOrError(deps, ref, target, name, run);
    await deps.crash("after-checks");
    const recorded = await recordChecksFact(deps.db, ref, { kind: "finished", evidence });
    const passed = evidence.checks.filter((c) => c.passed).length;
    deps.log("checks recorded", { job: ref.job, attempt: ref.attempt, sha: ref.sha, recorded, passed, total: evidence.checks.length, error: evidence.error });
    return { kind: recorded === "recorded" ? "recorded" : "lost_race", passed, failed: evidence.checks.length - passed, error: evidence.error };
  } finally {
    await terminateNamed(deps, name);
  }
}

async function evidenceOrError(deps: ChecksDeps, ref: ChecksRef, target: ChecksTarget, name: string, run: TaskAttempt): Promise<ChecksEvidence> {
  try {
    return await checkCommit(deps, ref, target, name);
  } catch (error) {
    const failure = classify(error);
    if (failure.kind !== "repeatable" && !run.last) throw error;
    deps.log("the checks could not run", { job: ref.job, sha: ref.sha, failure });
    return { clean: true, checks: [], error: failure.detail.slice(0, CHECKS_ERROR_MAX) };
  }
}

async function checkCommit(deps: ChecksDeps, ref: ChecksRef, target: ChecksTarget, name: string): Promise<ChecksEvidence> {
  if (!target.recipe) throw new Refused("the attempt pinned no recipe, so there are no checks to run");
  const recipe = await loadPinnedRecipe(deps.db, target.recipe);
  const plan = planChecks({ recipe, packageJson: null, files: [] });
  if (plan.checks.length === 0) throw new Refused("the pinned recipe names no checks");
  const sandboxId = await checksSandbox(deps, name, recipe, { repo: target.repo, recipeHash: target.recipe });
  const checkedOut = await checkoutCommit(deps, sandboxId, { repo: target.repo, jobKey: target.key, key: name, sha: ref.sha });
  if (checkedOut.kind === "blocked") throw new Refused(`the commit could not be fetched: ${checkedOut.outcome}`);
  const startedAt = deps.clock();
  const setup = await setupWorkspace(deps, { repo: target.repo, key: name }, sandboxId, target.recipe);
  const secrets = recipeSecrets(recipe, await deps.repoSecrets(target.repo));
  const values = secrets.map((s) => s.value);
  if (!setup.ok) return { clean: true, error: null, checks: [setupCheck(recipe, setup, startedAt, deps.clock(), { envNames: plan.envNames, secrets: values })] };
  const before = await checkoutState(deps, sandboxId, name);
  // Setup already ran through the turn's runner, so the plan's setup is not run again as a check.
  const checks = await runPlannedChecks({ checks: plan.checks, envNames: plan.envNames }, sandboxRunner(deps, sandboxId, name, secrets), { secrets: values, now: () => deps.clock().getTime() });
  const after = await checkoutState(deps, sandboxId, name);
  return { clean: before === after && after.split("\n")[0] === ref.sha, checks, error: null };
}

/** A failed setup is the evidence's one check, named custom (Setup on the page), so the head reads as failed, not missing. */
function setupCheck(recipe: Recipe, setup: Extract<SetupResult, { ok: false }>, startedAt: Date, endedAt: Date, redact: { envNames: readonly string[]; secrets: readonly string[] }): EvidenceCheck {
  return {
    name: "custom",
    command: recipe.setup.join(" && ").slice(0, 2_000),
    exitCode: setup.exitCode,
    startedAt: startedAt.toISOString(),
    durationMs: Math.max(0, endedAt.getTime() - startedAt.getTime()),
    outputTail: outputTail(`${setup.step}\n${setup.excerpt}`, redact),
    passed: false,
  };
}

/** Each check gets the secrets as setup does: written to the root-only setup directory, sourced and removed by its script. */
function sandboxRunner(deps: ChecksDeps, sandboxId: SandboxId, key: string, secrets: readonly RepoSecret[]): CheckRunner {
  const f = setupFiles(deps, key);
  const checkout = `${deps.workspace.rootInSandbox}/${key}`;
  const passed = secrets.length > 0 ? { file: f.env, names: secrets.map((s) => s.name) } : null;
  return async (command, timeoutMs) => {
    if (passed) await deps.sandboxes.writeFile(sandboxId, f.env, secretsFile(secrets));
    const script = checkScript(command, checkout, { user: deps.workspace.user, secrets: passed, limitSeconds: Math.ceil(timeoutMs / 1000) });
    const result = await deps.sandboxes.exec(sandboxId, `bash -c '${script.replaceAll("'", `'\\''`)}'`, { timeoutMs: timeoutMs + EXEC_GRACE_MS });
    return { exitCode: CHECK_STOPPED_EXITS.includes(result.exitCode) ? null : result.exitCode, output: result.stdout + result.stderr };
  };
}

async function checksSandbox(deps: ChecksDeps, name: string, recipe: Recipe, warm: WarmFor): Promise<SandboxId> {
  const [alive] = await deps.sandboxes.listFirstPage({ name, status: ALIVE });
  let sandbox = alive;
  if (!sandbox) {
    const spec = { name, networkPolicy: withHosts(deps.networkPolicy, recipeEgress(recipe)), env: {}, idleTimeoutSeconds: IDLE_TIMEOUT_SECONDS, timeoutSeconds: CHECKS_SANDBOX_TIMEOUT_SECONDS };
    const made = await createFromReadySnapshot(deps, spec, warm);
    if (made.kind === "no_snapshot") throw new Error("no ready base snapshot to start the checks sandbox from");
    sandbox = made.sandbox;
    deps.log("checks sandbox created", { name, sandboxId: sandbox.id, from: made.from, snapshotId: made.snapshotId });
    await deps.crash("after-create");
  }
  if (sandbox.status === "creating") await deps.sandboxes.waitUntilRunning(sandbox.id);
  return sandbox.id;
}

async function terminateNamed(deps: ChecksDeps, name: string): Promise<void> {
  for (const sandbox of await deps.sandboxes.listFirstPage({ name, status: ALIVE })) {
    await deps.sandboxes.terminate(sandbox.id);
    deps.log("checks sandbox terminated", { name, sandboxId: sandbox.id });
  }
}

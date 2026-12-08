import { buildScript, buildStepOf, type RecipeHash, type SandboxId, setupExcerpt, type TurnProgress } from "@factory/core";
import { loadPinnedRecipe, type SetupResult } from "@factory/db";
import { FACTORY_ROOT } from "@factory/driver/host";
import { randomBytes } from "node:crypto";
import type { TurnDeps } from "./deps";
import { ownDir } from "./ensure-sandbox";

const q = (arg: string) => `'${arg.replaceAll("'", `'\\''`)}'`;

/** How long a run waits past the in-sandbox time limit for the exit code before it throws and leaves the rest to a retry. */
const SETUP_GRACE_MS = 2 * 60_000;
const KILL_GRACE_SECONDS = 10;
const WAIT_TICKS = 300;
const LOG_TAIL_BYTES = 64 * 1024;

/**
 * Root-only, like the clone's private directory: the log holds whatever setup printed, and the agent could plant links
 * in a directory it can write.
 */
export function setupFiles(deps: Pick<TurnDeps, "driver">, key: string) {
  const dir = `${deps.driver.root ?? FACTORY_ROOT}/setup`;
  return { dir, script: `${dir}/${key}.sh`, log: `${dir}/${key}.log`, code: `${dir}/${key}.code`, lock: `${dir}/${key}.lock` };
}

type Files = ReturnType<typeof setupFiles>;

/**
 * Runs the script once per sandbox, however many runs launch it: the first runner to take the lock runs it and writes the
 * exit code, and any other finds the code and exits. The code arrives by rename, so a code file is always whole. The
 * script gets no lock descriptor, so a daemon a setup command leaves running cannot hold the lock.
 */
function runner(f: Files, limitSeconds: number): string {
  return [
    `[ -e ${q(f.code)} ] && exit 0`,
    `exec 9>${q(f.lock)}`,
    "flock 9",
    `[ -e ${q(f.code)} ] && exit 0`,
    `9>&- timeout -k ${KILL_GRACE_SECONDS} ${limitSeconds} bash ${q(f.script)} >${q(f.log)} 2>&1 </dev/null`,
    "st=$?",
    `echo "$st" >${q(`${f.code}.tmp`)} && mv -f ${q(`${f.code}.tmp`)} ${q(f.code)}`,
  ].join("\n");
}

const waitForCode = (f: Files) =>
  [`for _ in $(seq 1 ${WAIT_TICKS}); do [ -e ${q(f.code)} ] && break; sleep 0.2; done`, `if [ -e ${q(f.code)} ]; then cat ${q(f.code)}; else echo running; fi`].join("\n");

/**
 * The pinned recipe's setup, detached from this run: a retried task or a zombie run launches it again and waits for the
 * same exit code, and a crash between the exec and the fact converges on the code the first launch wrote.
 */
export async function setupWorkspace(deps: TurnDeps, p: TurnProgress, sandboxId: SandboxId, pinned: RecipeHash): Promise<SetupResult> {
  const recipe = await loadPinnedRecipe(deps.db, pinned);
  const f = setupFiles(deps, p.job.key);
  const { setupMs } = deps.timings;
  await deps.sandboxes.execOrThrow(sandboxId, ["set -e", ...ownDir(f.dir, "0700")].join("\n"));
  const draft = `${f.script}.${randomBytes(6).toString("hex")}`;
  await deps.sandboxes.writeFile(sandboxId, draft, buildScript(recipe, `${deps.workspace.rootInSandbox}/${p.job.key}`, { checks: false, user: deps.workspace.user }));
  await deps.sandboxes.execOrThrow(
    sandboxId,
    [
      "set -e",
      ...ownDir(f.dir, "0700"),
      `mv -f ${q(draft)} ${q(f.script)}`,
      `if [ ! -e ${q(f.code)} ]; then setsid bash -c ${q(runner(f, Math.ceil(setupMs / 1000)))} </dev/null >/dev/null 2>&1 & fi`,
    ].join("\n"),
  );
  await deps.crash("after-setup-launch");

  const giveUpAt = deps.clock().getTime() + setupMs + SETUP_GRACE_MS;
  for (;;) {
    const answer = (await deps.sandboxes.execOrThrow(sandboxId, waitForCode(f))).trim();
    if (answer !== "running") {
      const exitCode = Number(answer);
      if (!Number.isInteger(exitCode)) throw new Error(`setup's exit code file holds ${JSON.stringify(answer.slice(0, 100))}`);
      if (exitCode === 0) return { ok: true };
      const log = await deps.sandboxes.execOrThrow(sandboxId, `tail -c ${LOG_TAIL_BYTES} ${q(f.log)} 2>/dev/null || true`);
      return { ok: false, exitCode, step: buildStepOf(exitCode), excerpt: setupExcerpt(log, recipe) };
    }
    if (deps.clock().getTime() > giveUpAt) throw new Error(`setup wrote no exit code within ${Math.round((setupMs + SETUP_GRACE_MS) / 60_000)} minutes`);
  }
}

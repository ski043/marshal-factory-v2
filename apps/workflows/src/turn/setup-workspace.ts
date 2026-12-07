import {
  buildScript,
  buildStepOf,
  missingEnv,
  missingSecretsStep,
  type Recipe,
  type RecipeHash,
  type RepoFullName,
  redactSecrets,
  SECRET_MIN_LENGTH,
  type SandboxId,
  SETUP_EXCERPT_MAX,
  secretsFile,
  setupExcerpt,
  setupSecretNames,
} from "@factory/core";
import { loadPinnedRecipe, type RepoSecret, type SetupResult } from "@factory/db";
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
const SCAN_TIMEOUT_MS = 10 * 60_000;
const LEAKS_SHOWN = 10;
/** Enough to name every secret in a file; a value copied all over one file is one leak, not a reason to scan for minutes. */
const MATCHED_LINES_PER_FILE = 100;

/**
 * Root-only, like the clone's private directory: the log holds whatever setup printed, the env and scan files hold
 * secret values, and the agent could plant links in a directory it can write. Every name is fixed per job, so a retried
 * run overwrites the same files instead of leaving a second copy.
 */
export function setupFiles(deps: Pick<TurnDeps, "driver">, key: string) {
  const dir = `${deps.driver.root ?? FACTORY_ROOT}/setup`;
  return { dir, script: `${dir}/${key}.sh`, log: `${dir}/${key}.log`, code: `${dir}/${key}.code`, lock: `${dir}/${key}.lock`, env: `${dir}/${key}.env`, scan: `${dir}/${key}.scan` };
}

type Files = ReturnType<typeof setupFiles>;

/**
 * Runs the script once per sandbox, however many runs launch it: the first runner to take the lock runs it and writes the
 * exit code, and any other finds the code and exits. The code arrives by rename, so a code file is always whole. The
 * script gets no lock descriptor, so a daemon a setup command leaves running cannot hold the lock. The script reads and
 * removes the env file first thing; every runner removes it again on exit, so no path leaves it behind.
 */
function runner(f: Files, limitSeconds: number): string {
  return [
    `env_file=${q(f.env)}`,
    `trap 'rm -f "$env_file"' EXIT`,
    `[ -e ${q(f.code)} ] && exit 0`,
    `exec 9>${q(f.lock)}`,
    "flock 9",
    `[ -e ${q(f.code)} ] && exit 0`,
    `9>&- timeout -k ${KILL_GRACE_SECONDS} ${limitSeconds} bash ${q(f.script)} >${q(f.log)} 2>&1 </dev/null`,
    "st=$?",
    `echo "$st" >${q(`${f.code}.tmp`)} && mv -f ${q(`${f.code}.tmp`)} ${q(f.code)}`,
  ].join("\n");
}

/** Once the code exists no script will read the env file, so a copy a retry wrote while the first runner held the lock goes too. */
const waitForCode = (f: Files) =>
  [`for _ in $(seq 1 ${WAIT_TICKS}); do [ -e ${q(f.code)} ] && break; sleep 0.2; done`, `if [ -e ${q(f.code)} ]; then rm -f ${q(f.env)}; cat ${q(f.code)}; else echo running; fi`].join("\n");

/** A tail cut mid-line could start with the end of a secret, which no exact match would catch, so that line is dropped. */
const logTail = (f: Files) =>
  `if [ "$(wc -c < ${q(f.log)} 2>/dev/null || echo 0)" -gt ${LOG_TAIL_BYTES} ]; then tail -c ${LOG_TAIL_BYTES} ${q(f.log)} | tail -n +2; else cat ${q(f.log)} 2>/dev/null; fi; true`;

/**
 * Prints `file<TAB><n><TAB><path>` or `process<TAB><n><TAB><pid>` for each place that holds the n-th value of the scan
 * file: anything the agent can read once its turn starts. That is its checkout, its home, the shared temp directories, and
 * the environment of any process of its user that setup left running. Values reach grep as a pattern file, never argv,
 * which any user can read in /proc, and the matches stay in this script. With no agent user (local runs) the agent reads
 * whatever the factory can, so only the checkout is scanned: the host's own /tmp would prove nothing and take minutes.
 */
function scanScript(f: Files, checkout: string, user: string | null): string {
  const places = [q(checkout), ...(user ? ['"$home"', "/tmp", "/var/tmp", "/dev/shm"] : [])];
  return [
    "set -u",
    `patterns=${q(f.scan)}`,
    `trap 'rm -f "$patterns"' EXIT`,
    `home=${user ? `$(getent passwd ${q(user)} | cut -d: -f6)` : ""}`,
    "set --",
    `for d in ${places.join(" ")}; do [ -n "$d" ] && [ -d "$d/" ] && set -- "$@" "$d/"; done`,
    `nth() { n=0; while IFS= read -r v; do n=$((n+1)); [ "$v" = "$1" ] && echo "$n"; done < "$patterns"; }`,
    `if [ $# -gt 0 ]; then`,
    `  grep -raoF -m ${MATCHED_LINES_PER_FILE} -D skip --null -f "$patterns" -- "$@" 2>/dev/null | while IFS= read -r -d '' path && IFS= read -r m; do`,
    `    for n in $(nth "$m"); do printf 'file\\t%s\\t%s\\n' "$n" "$path"; done`,
    "  done",
    "fi",
    ...(user
      ? [
          `uid=$(id -u ${q(user)})`,
          `for p in /proc/[0-9]*; do`,
          `  [ "$(stat -c %u "$p" 2>/dev/null)" = "$uid" ] || continue`,
          `  tr '\\0' '\\n' < "$p/environ" 2>/dev/null | grep -aoF -f "$patterns" 2>/dev/null | while IFS= read -r m; do`,
          `    for n in $(nth "$m"); do printf 'process\\t%s\\t%s\\n' "$n" "\${p#/proc/}"; done`,
          "  done",
          "done",
        ]
      : []),
    "exit 0",
  ].join("\n");
}

async function leftBehind(deps: SetupDeps, sandboxId: SandboxId, f: Files, checkout: string, secrets: readonly RepoSecret[]): Promise<SetupResult | null> {
  const scanned = secrets.filter((s) => s.value.length >= SECRET_MIN_LENGTH);
  if (scanned.length === 0) return null;
  await deps.sandboxes.writeFile(sandboxId, f.scan, scanned.map((s) => `${s.value}\n`).join(""));
  const scan = await deps.sandboxes.exec(sandboxId, `bash -c ${q(scanScript(f, checkout, deps.workspace.user))}`, { timeoutMs: SCAN_TIMEOUT_MS });
  if (scan.exitCode !== 0) throw new Error(`the scan for setup's secrets exited ${scan.exitCode}`);
  const hits = scan.stdout
    .split("\n")
    .map((line) => line.split("\t"))
    .flatMap(([kind, n, where]) => {
      const secret = scanned[Number(n) - 1];
      return secret && where && (kind === "file" || kind === "process") ? [{ kind, name: secret.name, where: where.replace(/\/{2,}/g, "/") }] : [];
    });
  if (hits.length === 0) return null;
  const names = (kind: "file" | "process") => [...new Set(hits.filter((h) => h.kind === kind).map((h) => h.name))];
  const onDisk = names("file");
  const step = onDisk.length > 0 ? `setup left ${onDisk.join(", ")} on disk` : `setup left ${names("process").join(", ")} in a running process`;
  const lines = [...new Set(hits.map((h) => `${h.name}: ${h.kind === "file" ? h.where : `process ${h.where}`}`))];
  const excerpt = redactSecrets([...lines.slice(0, LEAKS_SHOWN), ...(lines.length > LEAKS_SHOWN ? [`and ${lines.length - LEAKS_SHOWN} more`] : [])].join("\n"), secrets.map((s) => s.value));
  return { ok: false, exitCode: null, step: step.length <= 200 ? step : `${step.slice(0, 199)}…`, excerpt: excerpt.slice(0, SETUP_EXCERPT_MAX) };
}

function missingSecrets(recipe: Recipe, saved: readonly RepoSecret[]): SetupResult | null {
  const missing = missingEnv(recipe, saved.map((s) => s.name));
  if (missing.length === 0) return null;
  const excerpt = `Save ${missing.join(", ")} under Secrets on /repos, then retry the job. Setup did not run.`;
  return { ok: false, exitCode: null, step: missingSecretsStep(missing), excerpt: excerpt.slice(0, SETUP_EXCERPT_MAX) };
}

/** The saved secrets the recipe's commands get (core `setupSecretNames`). */
export function recipeSecrets(recipe: Recipe, saved: readonly RepoSecret[]): RepoSecret[] {
  const names = setupSecretNames(recipe, saved.map((s) => s.name));
  return saved.filter((s) => names.includes(s.name));
}

/** What setup needs from a run: a turn's run, or a runChecks run in a sandbox of its own. */
export type SetupDeps = Pick<TurnDeps, "db" | "sandboxes" | "driver" | "workspace" | "repoSecrets" | "timings" | "clock"> & { crash: (point: "after-setup-launch") => void | Promise<void> };

/** The checkout is `<workspace root>/<key>`, and the key names setup's files, so each checkout's setup runs once. */
export interface SetupTarget {
  repo: RepoFullName;
  key: string;
}

/**
 * The pinned recipe's setup, detached from this run: a retried task or a zombie run launches it again and waits for the
 * same exit code, and a crash between the exec and the fact converges on the code the first launch wrote. The repo's
 * secrets reach the setup commands through a root-only file the script sources and removes; then every value is looked
 * for wherever the agent could read it.
 */
export async function setupWorkspace(deps: SetupDeps, target: SetupTarget, sandboxId: SandboxId, pinned: RecipeHash): Promise<SetupResult> {
  const recipe = await loadPinnedRecipe(deps.db, pinned);
  const saved = await deps.repoSecrets(target.repo);
  const missing = missingSecrets(recipe, saved);
  if (missing) return missing;
  const secrets = recipeSecrets(recipe, saved);
  const names = secrets.map((s) => s.name);
  const values = secrets.map((s) => s.value);
  const f = setupFiles(deps, target.key);
  const checkout = `${deps.workspace.rootInSandbox}/${target.key}`;
  const { setupMs } = deps.timings;
  await deps.sandboxes.execOrThrow(sandboxId, ["set -e", ...ownDir(f.dir, "0700")].join("\n"));
  const draft = `${f.script}.${randomBytes(6).toString("hex")}`;
  const script = buildScript(recipe, checkout, { checks: false, user: deps.workspace.user, secrets: secrets.length > 0 ? { file: f.env, names } : null });
  await deps.sandboxes.writeFile(sandboxId, draft, script);
  if (secrets.length > 0) await deps.sandboxes.writeFile(sandboxId, f.env, secretsFile(secrets));
  await deps.sandboxes.execOrThrow(
    sandboxId,
    [
      "set -e",
      ...ownDir(f.dir, "0700"),
      `chmod 600 ${q(f.env)} 2>/dev/null || true`,
      `mv -f ${q(draft)} ${q(f.script)}`,
      `if [ ! -e ${q(f.code)} ]; then setsid bash -c ${q(runner(f, Math.ceil(setupMs / 1000)))} </dev/null >/dev/null 2>&1 & else rm -f ${q(f.env)}; fi`,
    ].join("\n"),
  );
  await deps.crash("after-setup-launch");

  const giveUpAt = deps.clock().getTime() + setupMs + SETUP_GRACE_MS;
  for (;;) {
    const answer = (await deps.sandboxes.execOrThrow(sandboxId, waitForCode(f))).trim();
    if (answer !== "running") {
      const exitCode = Number(answer);
      if (!Number.isInteger(exitCode)) throw new Error(`setup's exit code file holds ${JSON.stringify(answer.slice(0, 100))}`);
      if (exitCode === 0) return (await leftBehind(deps, sandboxId, f, checkout, secrets)) ?? { ok: true };
      const log = await deps.sandboxes.execOrThrow(sandboxId, logTail(f));
      return { ok: false, exitCode, step: buildStepOf(exitCode), excerpt: setupExcerpt(log, recipe, values) };
    }
    if (deps.clock().getTime() > giveUpAt) throw new Error(`setup wrote no exit code within ${Math.round((setupMs + SETUP_GRACE_MS) / 60_000)} minutes`);
  }
}

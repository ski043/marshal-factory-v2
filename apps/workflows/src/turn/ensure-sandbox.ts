import type { SandboxId, TurnProgress } from "@factory/core";
import { loadTurnProgress, type ReadyBaseSnapshot, readyBaseSnapshot, recordTurnFact, retireBaseSnapshot } from "@factory/db";
import type { SandboxInfo, SandboxStatus } from "@factory/sandbox";
import { FACTORY_ROOT } from "@factory/driver/host";
import { randomBytes } from "node:crypto";
import { classify, Refused } from "../failure";
import type { CloneCredential, GitHubBlock, TurnDeps, WorkspaceSource } from "./deps";

const q = (arg: string) => `'${arg.replaceAll("'", `'\\''`)}'`;

const ALIVE: SandboxStatus[] = ["creating", "running", "suspending", "suspended", "resuming"];
const IDLE_TIMEOUT_SECONDS = 900;
/** Render's default workspace maximum (30 days). A snapshot-born sandbox would otherwise inherit the builder's short timeout, and later turns of the attempt reuse it after long waits. */
export const JOB_SANDBOX_TIMEOUT_SECONDS = 30 * 24 * 3600;
/** How many ready rows one attach tries, newest first, retiring each Render no longer has, before it ends with no snapshot. */
const READY_SNAPSHOTS_TRIED = 3;

export type Attach = { kind: "attached"; sandboxId: SandboxId } | { kind: "no_snapshot" };

export async function attachSandbox(deps: TurnDeps, p: TurnProgress, name: string): Promise<Attach> {
  let base = await readyBaseSnapshot(deps.db, deps.provisionHash, deps.groupId);
  if (!base) return { kind: "no_snapshot" };
  let [sandbox] = await deps.sandboxes.listFirstPage({ name, status: ALIVE });
  let created = false;
  if (!sandbox) {
    let made = await createFrom(deps, base, name);
    for (let tried = 1; made.kind === "snapshot_gone"; tried++) {
      base = tried < READY_SNAPSHOTS_TRIED ? await readyBaseSnapshot(deps.db, deps.provisionHash, deps.groupId) : null;
      if (!base) return { kind: "no_snapshot" };
      made = await createFrom(deps, base, name);
    }
    sandbox = made.sandbox;
    created = true;
    deps.log("sandbox created", { name, sandboxId: sandbox.id });
    await deps.crash("after-create");
  }
  if (sandbox.status === "creating") await deps.sandboxes.waitUntilRunning(sandbox.id);
  await recordTurnFact(deps.db, p, { kind: "sandbox_attached", name, sandboxId: sandbox.id, snapshotId: base.snapshotId });
  if (created) {
    const now = (await loadTurnProgress(deps.db, p.turn.id)).sandbox;
    if (now.state === "attached" && now.sandboxId !== sandbox.id) {
      deps.log("another run attached first; terminating this run's sandbox", { name, mine: sandbox.id, winner: now.sandboxId });
      await deps.sandboxes.terminate(sandbox.id);
    }
  }
  return { kind: "attached", sandboxId: sandbox.id };
}

async function createFrom(deps: TurnDeps, base: ReadyBaseSnapshot, name: string): Promise<{ kind: "created"; sandbox: SandboxInfo } | { kind: "snapshot_gone" }> {
  try {
    const sandbox = await deps.sandboxes.create({
      name,
      groupId: deps.groupId,
      source: { kind: "snapshot", snapshotId: base.snapshotId },
      networkPolicy: deps.networkPolicy,
      env: deps.sandboxEnv,
      idleTimeoutSeconds: IDLE_TIMEOUT_SECONDS,
      timeoutSeconds: JOB_SANDBOX_TIMEOUT_SECONDS,
    });
    return { kind: "created", sandbox };
  } catch (error) {
    if (classify(error).kind === "transient") throw error;
    const found = await deps.sandboxes.getSnapshot(deps.groupId, base.snapshotId);
    if (found?.status === "available") throw error;
    if (found?.status === "creating") throw new Error(`ready base snapshot ${base.id} points at ${base.snapshotId}, which Render reports still creating: ${String(error)}`);
    const retired = await retireBaseSnapshot(deps.db, base.id);
    deps.log("the ready base snapshot is unusable on Render", { buildId: base.id, snapshotId: base.snapshotId, renderStatus: found?.status ?? "not found", retired, error: String(error) });
    return { kind: "snapshot_gone" };
  }
}

export type Prepared = { kind: "prepared"; path: string; baseSha: string; mode: WorkspaceSource["mode"] } | { kind: "blocked"; outcome: GitHubBlock };

export const TOKEN_LEFT_EXIT = 3;
export const NO_MAIN_EXIT = 4;

/**
 * The lock, the token file and the root fetch's git dir live under the factory root, which the agent cannot write. In the
 * workspace a symlink it planted would point root's writes anywhere, and a directory at the lock path would stop the
 * script before the token file is removed.
 */
const privateDir = (deps: TurnDeps) => `${deps.driver.root ?? FACTORY_ROOT}/git`;
const bundleDir = (deps: TurnDeps) => `${deps.driver.root ?? FACTORY_ROOT}/bundles`;

const ownDir = (dir: string, mode: "0700" | "0755") => [
  `install -d -m ${mode} ${q(dir)}`,
  `if [ -L ${q(dir)} ] || [ -z "$(find ${q(dir)} -maxdepth 0 -type d -user "$(id -u)" -perm ${mode.slice(1)})" ]; then echo ${q(`${dir} is not a directory only this user owns`)} >&2; exit 1; fi`,
];

const holdLock = (deps: TurnDeps, key: string) => [...ownDir(privateDir(deps), "0700"), `exec 9>${q(`${privateDir(deps)}/${key}.lock`)}`, "flock 9"];

/** Every exit path removes the token file and, once the token was read, scans for it. */
function withToken(tokenFile: string, root: string, user: string | null, dir: string): string[] {
  const placesGitCanKeepIt = [q(root), "/etc/gitconfig", "/root/.gitconfig", "/root/.git-credentials", "/root/.config/git"];
  return [
    "scan() {",
    `  home=${user ? `$(getent passwd ${q(user)} | cut -d: -f6)` : ""}`,
    `  left=$(grep -rlsF -e "$token" ${placesGitCanKeepIt.join(" ")} \${home:+"$home"} 2>/dev/null || true)`,
    `  if [ -n "$left" ]; then rm -rf ${dir}; echo "$left" | head -5 >&2; exit ${TOKEN_LEFT_EXIT}; fi`,
    "}",
    `token_file=${q(tokenFile)}`,
    `trap 'st=$?; rm -f "$token_file"; if [ -n "\${token:-}" ]; then scan; fi; exit $st' EXIT`,
  ];
}

const authHeader = `export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.extraHeader GIT_CONFIG_VALUE_0="Authorization: Basic $(printf 'x-access-token:%s' "$token" | base64 | tr -d '\\n')"`;

export async function prepareWorkspace(deps: TurnDeps, p: TurnProgress, sandboxId: SandboxId): Promise<Prepared> {
  const { source } = deps;
  const access = source.mode === "clone" ? await source.access(p.job.repo) : null;
  if (access?.kind === "blocked") return access;
  const path = `/workspace/${p.job.key}`;
  const root = deps.workspace.rootInSandbox;
  const dir = q(`${root}/${p.job.key}`);
  const { user } = deps.workspace;
  const as = user ? `runuser -u ${q(user)} -- ` : "";
  const git = `9>&- ${as}git -c user.name=factory -c user.email=factory@localhost`;
  const owned = user ? `-o ${q(user)} -g ${q(user)} ` : "";

  if (source.mode === "scratch") {
    const baseSha = await runPrepare(deps, sandboxId, [
      "set -e",
      ...holdLock(deps, p.job.key),
      `[ -d ${dir} ] || install -d ${owned}${dir}`,
      `[ -d ${dir}/.git ] || ${git} -C ${dir} init -q -b main`,
      `${git} -C ${dir} rev-parse -q --verify HEAD >/dev/null || ${git} -C ${dir} commit -q --allow-empty -m 'factory scratch'`,
      `${git} -C ${dir} rev-parse HEAD`,
    ]);
    return { kind: "prepared", path, baseSha, mode: source.mode };
  }
  const checkout = await deps.sandboxes.exec(sandboxId, [...ownDir(privateDir(deps), "0700"), `test -d ${dir}/.git`].join("\n"));
  if (checkout.exitCode === 0) return { kind: "prepared", path, baseSha: await runPrepare(deps, sandboxId, ["set -e", ...holdLock(deps, p.job.key), `${git} -C ${dir} rev-parse HEAD`]), mode: source.mode };

  const credential = await source.mint(p.job.repo);
  try {
    const tokenFile = `${privateDir(deps)}/${p.job.key}.${randomBytes(6).toString("hex")}`;
    await deps.sandboxes.writeFile(sandboxId, tokenFile, credential.token);
    const tmp = q(`${root}/.${p.job.key}.clone`);
    const baseSha = await runPrepare(deps, sandboxId, [
      "set -e",
      ...withToken(tokenFile, root, user, dir),
      ...holdLock(deps, p.job.key),
      `token=$(cat ${q(tokenFile)}); rm -f ${q(tokenFile)}`,
      `if [ ! -d ${dir}/.git ]; then`,
      `  rm -rf ${tmp}`,
      `  install -d ${owned}${tmp}`,
      `  ${authHeader}`,
      `  if ! out=$(LC_ALL=C ${git} -c credential.helper= -c core.askPass= clone -q --single-branch --branch main -- ${q(credential.cloneUrl)} ${tmp} 2>&1); then`,
      `    echo "$out" >&2`,
      `    case "$out" in *"Remote branch main not found"*) exit ${NO_MAIN_EXIT};; esac`,
      "    exit 1",
      "  fi",
      "  unset GIT_CONFIG_COUNT GIT_CONFIG_KEY_0 GIT_CONFIG_VALUE_0",
      `  mv ${tmp} ${dir}`,
      "fi",
      `${git} -C ${dir} rev-parse HEAD`,
    ]);
    return { kind: "prepared", path, baseSha, mode: source.mode };
  } finally {
    await revoke(deps, credential);
  }
}

const AGENT_CONFIG_OFF = ["core.hooksPath=/dev/null", "gc.auto=0", "maintenance.auto=false", "core.alternateRefsCommand=", "core.alternateRefsPrefixes=", "core.fsmonitor=false"]
  .map((c) => `-c ${c}`)
  .join(" ");

export type Refreshed = { kind: "refreshed"; baseSha: string } | { kind: "blocked"; outcome: GitHubBlock };

/**
 * The token never reaches a process running as the agent's user, which a process the agent left behind could read, nor
 * the checkout's config, whose insteadOf or proxy would send it elsewhere: root fetches main into its own mirror under the
 * factory root, and the agent's user takes the new commits from a bundle.
 */
export async function refreshBase(deps: TurnDeps, p: TurnProgress, sandboxId: SandboxId): Promise<Refreshed> {
  const { source } = deps;
  if (source.mode === "scratch") throw new Refused("a scratch workspace has no origin to fetch main from");
  const access = await source.access(p.job.repo);
  if (access.kind === "blocked") return access;
  const have = p.workspace?.baseSha;
  if (!have) throw new Error(`turn ${p.turn.id} refreshes its base without a workspace`);
  const root = deps.workspace.rootInSandbox;
  const dir = q(`${root}/${p.job.key}`);
  const { user } = deps.workspace;
  // The checkout's config is the agent's: what it could run gets no lock fd, no stdout, and as few hooks as git allows.
  const agentGit = `9>&- ${user ? `runuser -u ${q(user)} -- ` : ""}git ${AGENT_CONFIG_OFF}`;
  const agentLog = q(`${privateDir(deps)}/${p.job.key}.agent.log`);
  const asAgent = (command: string) => [`if ! ${agentGit} -C ${dir} ${command} >${agentLog} 2>&1; then cat ${agentLog} >&2; exit 1; fi`];
  const mirror = q(`${privateDir(deps)}/${p.job.key}.git`);
  const bundle = q(`${bundleDir(deps)}/${p.job.key}.bundle`);
  const credential = await source.mint(p.job.repo);
  try {
    const tokenFile = `${privateDir(deps)}/${p.job.key}.${randomBytes(6).toString("hex")}`;
    const ready = await deps.sandboxes.exec(sandboxId, ["set -e", ...ownDir(privateDir(deps), "0700")].join("\n"));
    if (ready.exitCode !== 0) throw new Error(`refresh_base could not make its private directory: ${ready.stderr.trim().slice(-500)}`);
    await deps.sandboxes.writeFile(sandboxId, tokenFile, credential.token);
    const baseSha = await runPrepare(
      deps,
      sandboxId,
      [
        "set -e",
        ...withToken(tokenFile, root, user, dir),
        ...holdLock(deps, p.job.key),
        ...ownDir(bundleDir(deps), "0755"),
        `token=$(cat ${q(tokenFile)}); rm -f ${q(tokenFile)}`,
        "export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null",
        `[ -d ${mirror} ] || git init -q --bare ${mirror}`,
        authHeader,
        `if ! out=$(LC_ALL=C git -C ${mirror} -c credential.helper= -c core.askPass= -c gc.auto=0 -c maintenance.auto=false fetch -q --no-tags -- ${q(credential.cloneUrl)} +refs/heads/main:refs/heads/main 2>&1); then`,
        `  echo "$out" >&2`,
        `  case "$out" in *"couldn't find remote ref"*) exit ${NO_MAIN_EXIT};; esac`,
        "  exit 1",
        "fi",
        "unset GIT_CONFIG_COUNT GIT_CONFIG_KEY_0 GIT_CONFIG_VALUE_0",
        `sha=$(git -C ${mirror} rev-parse --verify 'refs/heads/main^{commit}')`,
        `if [ "$sha" != ${have} ]; then`,
        `  if git -C ${mirror} merge-base --is-ancestor ${have} "$sha" 2>/dev/null; then since=^${have}; else since=; fi`,
        `  git -C ${mirror} bundle create ${bundle} refs/heads/main $since 2>/dev/null`,
        `  chmod 0644 ${bundle}`,
        ...asAgent(`fetch -q --no-tags ${bundle} +refs/heads/main:refs/remotes/origin/main`),
        `  rm -f ${bundle}`,
        "fi",
        ...asAgent(`update-ref refs/remotes/origin/main "$sha"`),
        `rm -f ${agentLog}`,
        `git -C ${mirror} rev-parse --verify 'refs/heads/main^{commit}'`,
      ],
      "fetch",
    );
    return { kind: "refreshed", baseSha };
  } finally {
    await revoke(deps, credential);
  }
}

async function runPrepare(deps: TurnDeps, sandboxId: SandboxId, lines: string[], via: "clone" | "fetch" = "clone"): Promise<string> {
  const run = await deps.sandboxes.exec(sandboxId, lines.join("\n"));
  const stderr = run.stderr.trim().slice(-2_000);
  if (run.exitCode === TOKEN_LEFT_EXIT) throw new Refused(`the clone token was still in the sandbox after the ${via} (${stderr.slice(0, 500)}); the checkout was removed`);
  if (run.exitCode === NO_MAIN_EXIT) throw new Refused(`the repo has no main branch to ${via}: ${stderr}`);
  if (run.exitCode !== 0) throw new Error(`${via === "clone" ? "prepare_workspace" : "refresh_base"} exited ${run.exitCode}: ${stderr}`);
  return run.stdout.trim().split("\n").at(-1) ?? "";
}

async function revoke(deps: TurnDeps, credential: CloneCredential): Promise<void> {
  try {
    await credential.revoke();
  } catch (error) {
    deps.log("could not revoke the clone token; it expires within the hour", { error: String(error) });
  }
}

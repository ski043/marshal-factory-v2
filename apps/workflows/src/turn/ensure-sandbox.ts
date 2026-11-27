import type { SandboxId, TurnProgress } from "@factory/core";
import { loadTurnProgress, type ReadyBaseSnapshot, readyBaseSnapshot, recordTurnFact, retireBaseSnapshot } from "@factory/db";
import type { SandboxInfo, SandboxStatus } from "@factory/sandbox";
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

const holdLock = (lock: string) => [`exec 9>${q(lock)}`, "flock 9"];

export type Prepared = { kind: "prepared"; path: string; baseSha: string; mode: WorkspaceSource["mode"] } | { kind: "blocked"; outcome: GitHubBlock };

export const TOKEN_LEFT_EXIT = 3;
export const NO_MAIN_EXIT = 4;

export async function prepareWorkspace(deps: TurnDeps, p: TurnProgress, sandboxId: SandboxId): Promise<Prepared> {
  const { source } = deps;
  const access = source.mode === "clone" ? await source.access(p.job.repo) : null;
  if (access?.kind === "blocked") return access;
  const path = `/workspace/${p.job.key}`;
  const root = deps.workspace.rootInSandbox;
  const dir = q(`${root}/${p.job.key}`);
  const { user } = deps.workspace;
  const as = user ? `runuser -u ${q(user)} -- ` : "";
  const git = `${as}git -c user.name=factory -c user.email=factory@localhost`;
  const owned = user ? `-o ${q(user)} -g ${q(user)} ` : "";
  const secrets = `${root}/.factory-secrets`;
  const head = (lines: string[]) => runPrepare(deps, sandboxId, ["set -e", ...holdLock(`${root}/.${p.job.key}.prepare`), ...lines, `${git} -C ${dir} rev-parse HEAD`]);

  if (source.mode === "scratch") {
    const baseSha = await head([
      `[ -d ${dir} ] || install -d ${owned}${dir}`,
      `[ -d ${dir}/.git ] || ${git} -C ${dir} init -q -b main`,
      `${git} -C ${dir} rev-parse -q --verify HEAD >/dev/null || ${git} -C ${dir} commit -q --allow-empty -m 'factory scratch'`,
    ]);
    return { kind: "prepared", path, baseSha, mode: source.mode };
  }
  const checkout = await deps.sandboxes.exec(sandboxId, `install -d -m 0700 ${q(secrets)} && test -d ${dir}/.git`);
  if (checkout.exitCode === 0) return { kind: "prepared", path, baseSha: await head([]), mode: source.mode };

  const credential = await source.mint(p.job.repo);
  try {
    const tokenFile = `${secrets}/${p.job.key}.${randomBytes(6).toString("hex")}`;
    await deps.sandboxes.writeFile(sandboxId, tokenFile, credential.token);
    const tmp = q(`${root}/.${p.job.key}.clone`);
    const baseSha = await head([
      `token=$(cat ${q(tokenFile)}); rm -f ${q(tokenFile)}`,
      `if [ ! -d ${dir}/.git ]; then`,
      `  rm -rf ${tmp}`,
      `  install -d ${owned}${tmp}`,
      `  export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.extraHeader GIT_CONFIG_VALUE_0="Authorization: Basic $(printf 'x-access-token:%s' "$token" | base64 | tr -d '\\n')"`,
      `  if ! out=$(LC_ALL=C ${git} -c credential.helper= -c core.askPass= clone -q --single-branch --branch main -- ${q(credential.cloneUrl)} ${tmp} 2>&1); then`,
      `    echo "$out" >&2`,
      `    case "$out" in *"Remote branch main not found"*) exit ${NO_MAIN_EXIT};; esac`,
      "    exit 1",
      "  fi",
      "  unset GIT_CONFIG_COUNT GIT_CONFIG_KEY_0 GIT_CONFIG_VALUE_0",
      `  mv ${tmp} ${dir}`,
      "fi",
      ...scanForToken(root, user, dir),
    ]);
    return { kind: "prepared", path, baseSha, mode: source.mode };
  } finally {
    await revoke(deps, credential);
  }
}

export type Refreshed = { kind: "refreshed"; baseSha: string } | { kind: "blocked"; outcome: GitHubBlock };

/**
 * Fetches main into the checkout's origin/main for a conflict turn (contract §5.3), on prepare_workspace's token path.
 * The checkout's config is the agent's, and an insteadOf or a proxy there would carry the token elsewhere, so the fetch
 * runs in a fresh git dir with no global or system config, from the minted URL, into the checkout's object store.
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
  const git = `${user ? `runuser -u ${q(user)} -- ` : ""}git`;
  const owned = user ? `-o ${q(user)} -g ${q(user)} ` : "";
  const tmp = q(`${root}/.${p.job.key}.refresh`);
  const credential = await source.mint(p.job.repo);
  try {
    const tokenFile = `${root}/.factory-secrets/${p.job.key}.${randomBytes(6).toString("hex")}`;
    await deps.sandboxes.writeFile(sandboxId, tokenFile, credential.token);
    const baseSha = await runPrepare(
      deps,
      sandboxId,
      [
        "set -e",
        ...holdLock(`${root}/.${p.job.key}.prepare`),
        `token=$(cat ${q(tokenFile)}); rm -f ${q(tokenFile)}`,
        `rm -rf ${tmp}`,
        `install -d ${owned}${tmp}`,
        `export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_DIR=${tmp} GIT_OBJECT_DIRECTORY=${dir}/.git/objects`,
        `${git} init -q --bare ${tmp}`,
        `${git} update-ref refs/heads/main ${have}`,
        `export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.extraHeader GIT_CONFIG_VALUE_0="Authorization: Basic $(printf 'x-access-token:%s' "$token" | base64 | tr -d '\n')"`,
        `if ! out=$(LC_ALL=C ${git} -c credential.helper= -c core.askPass= fetch -q --no-tags -- ${q(credential.cloneUrl)} +refs/heads/main:refs/heads/main 2>&1); then`,
        `  echo "$out" >&2`,
        `  case "$out" in *"couldn't find remote ref"*) exit ${NO_MAIN_EXIT};; esac`,
        "  exit 1",
        "fi",
        "unset GIT_CONFIG_COUNT GIT_CONFIG_KEY_0 GIT_CONFIG_VALUE_0",
        `sha=$(${git} rev-parse --verify refs/heads/main)`,
        "unset GIT_DIR GIT_OBJECT_DIRECTORY",
        `rm -rf ${tmp}`,
        `${git} -c core.hooksPath=/dev/null -C ${dir} update-ref refs/remotes/origin/main "$sha"`,
        ...scanForToken(root, user, dir),
        `echo "$sha"`,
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

function scanForToken(root: string, user: string | null, dir: string): string[] {
  const placesGitCanKeepIt = [q(root), "/etc/gitconfig", "/root/.gitconfig", "/root/.git-credentials", "/root/.config/git"];
  return [
    `home=${user ? `$(getent passwd ${q(user)} | cut -d: -f6)` : ""}`,
    `left=$(grep -rlsF -e "$token" ${placesGitCanKeepIt.join(" ")} \${home:+"$home"} 2>/dev/null || true)`,
    `if [ -n "$left" ]; then rm -rf ${dir}; echo "$left" | head -5 >&2; exit ${TOKEN_LEFT_EXIT}; fi`,
    "unset token",
  ];
}

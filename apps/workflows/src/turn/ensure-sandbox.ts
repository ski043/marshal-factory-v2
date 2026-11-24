import type { SandboxId, TurnProgress } from "@factory/core";
import { loadTurnProgress, readyBaseSnapshot, recordTurnFact } from "@factory/db";
import type { SandboxStatus } from "@factory/sandbox";
import type { GitHubBlock, TurnDeps, WorkspaceSource } from "./deps";

const q = (arg: string) => `'${arg.replaceAll("'", `'\\''`)}'`;

const ALIVE: SandboxStatus[] = ["creating", "running", "suspending", "suspended", "resuming"];
const IDLE_TIMEOUT_SECONDS = 900;

export type Attach = { kind: "attached"; sandboxId: SandboxId } | { kind: "no_snapshot" };

export async function attachSandbox(deps: TurnDeps, p: TurnProgress, name: string): Promise<Attach> {
  const base = await readyBaseSnapshot(deps.db, deps.provisionHash, deps.groupId);
  if (!base) return { kind: "no_snapshot" };
  let [sandbox] = await deps.sandboxes.listFirstPage({ name, status: ALIVE });
  let created = false;
  if (!sandbox) {
    sandbox = await deps.sandboxes.create({
      name,
      groupId: deps.groupId,
      source: { kind: "snapshot", snapshotId: base.snapshotId },
      networkPolicy: deps.networkPolicy,
      env: deps.sandboxEnv,
      idleTimeoutSeconds: IDLE_TIMEOUT_SECONDS,
    });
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

const STALE_LOCK_MINUTES = 1;

/**
 * Shell lines that wait for a lock directory and free it when the script exits. A zombie run and
 * its retry can prepare one checkout at once, and the command outlives a task that dies.
 */
const holdLockDir = (lock: string) => [
  `lock=${q(lock)}`,
  `until mkdir "$lock" 2>/dev/null; do find "$lock" -maxdepth 0 -mmin +${STALE_LOCK_MINUTES} -exec rmdir {} \\; 2>/dev/null || true; sleep 0.2; done`,
  `trap 'rmdir "$lock"' EXIT`,
];

export type Prepared = { kind: "prepared"; path: string; baseSha: string; mode: WorkspaceSource["mode"] } | { kind: "blocked"; outcome: GitHubBlock };

export const TOKEN_LEFT_EXIT = 3;

export class TokenLeft extends Error {
  override readonly name = "TokenLeft";
}

/** The clean URL is what the agent sees as origin: the token lives only in the clone command. */
const withoutCredentials = (cloneUrl: string) => {
  const url = new URL(cloneUrl);
  url.username = "";
  url.password = "";
  return url.toString();
};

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
  const fill = access
    ? [
        `if [ ! -d ${dir}/.git ]; then`,
        `  tmp=${q(`${root}/.${p.job.key}.clone`)}`,
        `  rm -rf "$tmp"`,
        `  install -d ${owned}"$tmp"`,
        `  ${git} -c credential.helper= -c core.askPass= clone -q --single-branch --branch main -- ${q(access.cloneUrl)} "$tmp"`,
        `  ${git} -C "$tmp" remote set-url origin ${q(withoutCredentials(access.cloneUrl))}`,
        `  mv "$tmp" ${dir}`,
        "fi",
        ...scanForToken(access.token, root, user, dir),
      ]
    : [
        `[ -d ${dir} ] || install -d ${owned}${dir}`,
        `[ -d ${dir}/.git ] || ${git} -C ${dir} init -q -b main`,
        `${git} -C ${dir} rev-parse -q --verify HEAD >/dev/null || ${git} -C ${dir} commit -q --allow-empty -m 'factory scratch'`,
      ];
  const run = await deps.sandboxes.exec(sandboxId, ["set -e", ...holdLockDir(`${root}/.${p.job.key}.prepare`), ...fill, `${git} -C ${dir} rev-parse HEAD`].join("\n"));
  if (run.exitCode === TOKEN_LEFT_EXIT) throw new TokenLeft(`the clone token was still in the sandbox after the clone (${run.stderr.trim().slice(0, 500)}); the checkout was removed`);
  if (run.exitCode !== 0) throw new Error(`prepare_workspace exited ${run.exitCode}: ${run.stderr.slice(-2_000)}`);
  return { kind: "prepared", path, baseSha: run.stdout.trim().split("\n").at(-1) ?? "", mode: source.mode };
}

/** Git writes credentials only through config and helpers; the clone disables helpers, so these are where a token could stay. */
function scanForToken(token: string, root: string, user: string | null, dir: string): string[] {
  const places = [q(root), "/etc/gitconfig", "/root/.gitconfig", "/root/.git-credentials", "/root/.config/git"];
  return [
    `token=${q(token)}`,
    `home=${user ? `$(getent passwd ${q(user)} | cut -d: -f6)` : ""}`,
    `left=$(grep -rlsF -e "$token" ${places.join(" ")} \${home:+"$home"} 2>/dev/null || true)`,
    `if [ -n "$left" ]; then rm -rf ${dir}; echo "$left" | head -5 >&2; exit ${TOKEN_LEFT_EXIT}; fi`,
    "unset token",
  ];
}

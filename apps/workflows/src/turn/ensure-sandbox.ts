import type { SandboxId, SnapshotId, TurnProgress } from "@factory/core";
import { loadTurnProgress, readyBaseSnapshot, recordTurnFact } from "@factory/db";
import { driverHost } from "@factory/driver/host";
import type { SandboxStatus } from "@factory/sandbox";
import type { TurnDeps } from "./deps";

const q = (arg: string) => `'${arg.replaceAll("'", `'\\''`)}'`;

const ALIVE: SandboxStatus[] = ["creating", "running", "suspending", "suspended", "resuming"];
const IDLE_TIMEOUT_SECONDS = 900;

export type Attach = { kind: "attached"; sandboxId: SandboxId } | { kind: "no_snapshot" };

/**
 * Adopts the sandbox named for the attempt, or creates it from the current base snapshot, then
 * records sandbox.attached. A crash after create is found by name next time. When two runs both
 * created one, the fence picks the winner and the loser terminates its own.
 */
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
  await recordTurnFact(deps.db, p, { kind: "sandbox_attached", name, sandboxId: sandbox.id, snapshotId: base.snapshotId satisfies SnapshotId });
  if (created) {
    const now = (await loadTurnProgress(deps.db, p.turn.id)).sandbox;
    if (now.state === "attached" && now.sandboxId !== sandbox.id) {
      deps.log("another run attached first; terminating this run's sandbox", { name, mine: sandbox.id, winner: now.sandboxId });
      await deps.sandboxes.terminate(sandbox.id);
    }
  }
  return { kind: "attached", sandboxId: sandbox.id };
}

/**
 * Installs the driver and makes /workspace/<job key> a git checkout owned by the agent user. In
 * scratch mode (no GitHub credential before step 7) that is an empty repo with one commit, whose
 * HEAD is the base. A rerun reuses whatever an earlier run left: the driver hasn't started, so
 * HEAD is still the base.
 */
export async function prepareWorkspace(deps: TurnDeps, p: TurnProgress, sandboxId: SandboxId): Promise<{ path: string; baseSha: string }> {
  await driverHost(deps.sandboxes, sandboxId, deps.driver).install();
  const path = `/workspace/${p.job.key}`;
  const dir = q(`${deps.workspace.root}/${p.job.key}`);
  const { user } = deps.workspace;
  const as = user ? `runuser -u ${q(user)} -- ` : "";
  const git = `${as}git -c user.name=factory -c user.email=factory@localhost`;
  const out = await deps.sandboxes.execOrThrow(
    sandboxId,
    [
      "set -e",
      // A zombie and its retry can prepare at once; git init and the first commit must not interleave.
      // The command outlives a dead task, so its trap frees the lock; a lock older than a minute is stale.
      `lock=${q(`${deps.workspace.root}/.${p.job.key}.prepare`)}`,
      `until mkdir "$lock" 2>/dev/null; do find "$lock" -maxdepth 0 -mmin +1 -exec rmdir {} \\; 2>/dev/null || true; sleep 0.2; done`,
      `trap 'rmdir "$lock"' EXIT`,
      `[ -d ${dir} ] || install -d ${user ? `-o ${q(user)} -g ${q(user)} ` : ""}${dir}`,
      `cd ${dir}`,
      `[ -d .git ] || ${git} init -q -b main`,
      `${git} rev-parse -q --verify HEAD >/dev/null || ${git} commit -q --allow-empty -m 'factory scratch'`,
      `${git} rev-parse HEAD`,
    ].join("\n"),
  );
  return { path, baseSha: out.trim().split("\n").at(-1) ?? "" };
}

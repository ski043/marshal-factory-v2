import { TurnId } from "@factory/core";
import { type Db, loadTurnProgress } from "@factory/db";
import { driverHost, type DriverHostOptions, FACTORY_ROOT, turnPaths } from "@factory/driver/host";
import type { SandboxClient } from "@factory/sandbox";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";

export const ControlInput = z.strictObject({
  turn: TurnId,
  action: z.enum(["kill_driver", "stop"]),
  waitMs: z.number().int().positive().max(600_000).default(300_000),
});

const POLL_MS = 250;

/**
 * Live check for a turn that ends in the sandbox, not in the task: SIGKILL the driver or send it
 * a stop, then list the agent user's processes the moment driver.finished, and then turn.ended,
 * is stored.
 */
export async function controlTurn(deps: { db: Db; sandboxes: SandboxClient; driver: DriverHostOptions }, input: z.infer<typeof ControlInput>) {
  const p = await loadTurnProgress(deps.db, input.turn);
  if (p.sandbox.state !== "attached" || p.turn.life.phase !== "running") throw new Error(`turn ${input.turn} is not running in a sandbox`);
  const { sandboxId } = p.sandbox;
  const runner = async () =>
    (await deps.sandboxes.exec(sandboxId, "ps -o pid,stat,args --no-headers -u runner 2>/dev/null || true")).stdout.split("\n").filter(Boolean);

  const before = await runner();
  let acted: string;
  if (input.action === "kill_driver") {
    const owner = turnPaths(deps.driver.root ?? FACTORY_ROOT, input.turn).owner;
    acted = (await deps.sandboxes.execOrThrow(sandboxId, `pid=$(grep -o '"pid":[0-9]*' '${owner}' | cut -d: -f2); kill -KILL "$pid"; echo "$pid"`)).trim();
  } else {
    acted = `ops-stop-${Date.now()}`;
    await driverHost(deps.sandboxes, sandboxId, deps.driver).control(input.turn, { type: "stop", control_id: acted, reason: "job_stopped" });
  }

  const started = Date.now();
  const seen: { what: "driver.finished" | "turn.ended"; afterMs: number; runner: string[] }[] = [];
  let outcome: string | null = null;
  while (Date.now() - started < input.waitMs && !outcome) {
    const now = await loadTurnProgress(deps.db, input.turn);
    if (now.turn.finished && !seen.some((s) => s.what === "driver.finished")) seen.push({ what: "driver.finished", afterMs: Date.now() - started, runner: await runner() });
    if (now.turn.life.phase === "ended") {
      outcome = now.turn.life.outcome;
      seen.push({ what: "turn.ended", afterMs: Date.now() - started, runner: await runner() });
    } else await sleep(POLL_MS);
  }
  return { turn: input.turn, sandboxId, action: input.action, acted, runnerBefore: before, seen, outcome };
}

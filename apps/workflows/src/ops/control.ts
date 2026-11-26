import { ControlId, controlIdOf, TurnId } from "@factory/core";
import { type Db, loadTurnProgress } from "@factory/db";
import { type ControlMessage, driverHost, type DriverHostOptions, FACTORY_ROOT, shellQuote, turnPaths } from "@factory/driver/host";
import { TEXT_MAX } from "@factory/events";
import { randomUUID } from "node:crypto";
import type { SandboxClient } from "@factory/sandbox";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";

const waitMs = z.number().int().positive().max(600_000).default(300_000);
export const ControlInput = z.discriminatedUnion("action", [
  z.strictObject({ turn: TurnId, action: z.enum(["kill_driver", "stop", "interrupt"]), requestId: z.string().min(1).max(200).optional(), waitMs }),
  z.strictObject({ turn: TurnId, action: z.literal("steer"), message: z.string().min(1).max(TEXT_MAX), requestId: z.string().min(1).max(200).optional(), waitMs }),
]);

/** Render retries a run under the same task run id, so a retry finds the file its earlier attempt wrote and the driver reads the control once. */
export function controlFileId(kind: "steer" | "interrupt", key: string, existing: readonly string[], now: Date): ControlId {
  const fresh = controlIdOf(kind, now, key);
  const tail = `${fresh.slice(fresh.indexOf("-"))}.json`;
  const prior = existing.find((name) => name.endsWith(tail));
  return prior ? ControlId.parse(prior.slice(0, -".json".length)) : fresh;
}

const POLL_MS = 250;

export async function controlTurn(deps: { db: Db; sandboxes: SandboxClient; driver: DriverHostOptions }, input: z.infer<typeof ControlInput>, runId: string | undefined) {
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
    if (input.action === "stop") acted = `ops-stop-${Date.now()}`;
    else {
      const dir = turnPaths(deps.driver.root ?? FACTORY_ROOT, input.turn).control;
      const existing = (await deps.sandboxes.exec(sandboxId, `ls -1 ${shellQuote(dir)} 2>/dev/null || true`)).stdout.split("\n").filter(Boolean);
      acted = controlFileId(input.action, `${input.turn}:${input.requestId ?? runId ?? randomUUID()}`, existing, new Date());
    }
    const message: ControlMessage =
      input.action === "stop"
        ? { type: "stop", control_id: acted, reason: "job_stopped" }
        : input.action === "steer"
          ? { type: "steer", control_id: acted, message: input.message }
          : { type: "cancel", control_id: acted };
    await driverHost(deps.sandboxes, sandboxId, deps.driver).control(input.turn, message);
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
  return { turn: input.turn, sandboxId, action: input.action, acted, writtenAt: new Date(started).toISOString(), runnerBefore: before, seen, outcome };
}

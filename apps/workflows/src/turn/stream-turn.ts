import { DEADLINE_CONTROL_ID, HARD_DEADLINE_GRACE_MS, type TurnProgress, type TurnStep } from "@factory/core";
import { driverHost } from "@factory/driver/host";
import type { LineProtocolError } from "@factory/events";
import { setTimeout as sleep } from "node:timers/promises";
import type { TurnDeps } from "./deps";
import { TurnIngester } from "./ingest";

export type StreamEnd =
  | { kind: "finished" }
  | { kind: "lost" }
  | { kind: "not_started"; detail: string }
  | { kind: "protocol_mismatch"; detail: string }
  | { kind: "protocol_error"; error: LineProtocolError | "gap" | "finished_unseen" }
  | { kind: "sandbox_gone" }
  | { kind: "hard_deadline" };

const MIN_SEGMENT_MS = 1_000;
/** The driver says start_failed when its child has not claimed the turn yet; a later start finds it running. */
const START_ATTEMPTS = 5;

export async function streamTurn(deps: TurnDeps, p: TurnProgress, step: Extract<TurnStep, { kind: "follow" }>): Promise<StreamEnd> {
  const host = driverHost(deps.sandboxes, step.sandboxId, deps.driver);
  const turn = p.turn.id;
  let started = await host.start(turn);
  for (let failures = 1; started.kind === "start_failed" && failures < START_ATTEMPTS; failures++) {
    deps.log("driver start failed; retrying", { turn, detail: started.detail, failures });
    await sleep(deps.timings.reattachDelayMs(failures));
    started = await host.start(turn);
  }
  switch (started.kind) {
    case "started":
      await deps.crash("after-driver-start");
      break;
    case "running":
    case "finished":
    case "lost":
      break;
    case "no_input":
      return { kind: "not_started", detail: "input.json is missing" };
    case "start_failed":
      return { kind: "not_started", detail: started.detail };
    case "protocol_mismatch":
      return { kind: "protocol_mismatch", detail: started.detail };
    case "gone":
      return { kind: "sandbox_gone" };
  }

  const hard = step.deadline.getTime() + HARD_DEADLINE_GRACE_MS;
  let segment: { abort(): void } | null = null;
  const ingester = new TurnIngester({
    db: deps.db,
    ctx: { job: p.job.id, jobKey: p.job.key, attempt: p.attempt, turn },
    after: step.after,
    crash: deps.crash,
    batchLines: deps.timings.batchLines,
    batchMs: deps.timings.batchMs,
    abort: () => segment?.abort(),
  });
  for (let dropped = 0; ; ) {
    const now = deps.clock().getTime();
    if (now >= step.deadline.getTime()) {
      await host.control(turn, { type: "stop", control_id: DEADLINE_CONTROL_ID, reason: "deadline" }).catch((error: unknown) => {
        deps.log("could not upload the deadline stop; following on to the hard deadline", { turn, error: String(error) });
      });
    }
    const until = now < step.deadline.getTime() ? step.deadline.getTime() : hard;
    const controller = new AbortController() as unknown as { abort(): void; signal: AbortSignal };
    segment = controller;
    const end = await host.follow(turn, ingester.committed, (line) => ingester.push(line), {
      maxMs: Math.max(MIN_SEGMENT_MS, Math.min(deps.timings.segmentMs, until - now)),
      signal: controller.signal,
    });
    await ingester.flush();
    const stop = ingester.stop;
    if (stop?.kind === "protocol") return { kind: "protocol_error", error: stop.error };
    if (stop?.kind === "failed") throw stop.error;
    if (ingester.finished) return { kind: "finished" };
    switch (end.kind) {
      case "lost":
        return { kind: "lost" };
      case "not_started":
        return { kind: "not_started", detail: "the follower found no driver" };
      case "protocol_mismatch":
        return { kind: "protocol_mismatch", detail: end.detail };
      case "gone":
        return { kind: "sandbox_gone" };
      case "paused":
        if (now >= hard) return { kind: "hard_deadline" };
        dropped = 0;
        continue;
      case "finished":
        // The follower printed the log through its terminal line and all of it is committed, so the driver's end was refused.
        return { kind: "protocol_error", error: "finished_unseen" };
      case "dropped":
        if (now >= hard) return { kind: "hard_deadline" };
        dropped++;
        deps.log("follow segment dropped", { turn, after: ingester.committed, error: String(end.error), dropped });
        await sleep(deps.timings.reattachDelayMs(dropped));
    }
  }
}

import type { ClockFact } from "@factory/core";
import { checksFinished, checksStarted, commandEnded, commandStarted, sandboxAttached, sandboxReleased, turnEnded, turnStarted } from "./factory";
import type { StoredEvent } from "./registry";

export const CLOCK_TYPES = [sandboxAttached.type, turnStarted.type, turnEnded.type, commandStarted.type, commandEnded.type, checksStarted.type, checksFinished.type, sandboxReleased.type] as const;

export function clockFactsOf(event: StoredEvent, at: number, streamAttempt: number | null): { attempt: number | null; facts: ClockFact[] } {
  return { attempt: event.type === sandboxReleased.type ? event.payload.attempt : streamAttempt, facts: factsOf(event, at) };
}

function factsOf(event: StoredEvent, at: number): ClockFact[] {
  switch (event.type) {
    case sandboxAttached.type:
      return [
        { kind: "began", key: `attached:${at}`, at, sandbox: "job" },
        { kind: "ended", key: `attached:${at}`, at },
      ];
    case turnStarted.type:
      return [{ kind: "began", key: `turn:${event.payload.turn_id}`, at, sandbox: "job" }];
    case turnEnded.type:
      return [{ kind: "ended", key: `turn:${event.payload.turn_id}`, at }];
    case commandStarted.type:
      return [{ kind: "began", key: `command:${event.payload.id}`, at, sandbox: "job" }];
    case commandEnded.type:
      return [{ kind: "ended", key: `command:${event.payload.id}`, at }];
    case checksStarted.type:
      return [{ kind: "began", key: `checks:${event.payload.sha}`, at, sandbox: "checks" }];
    case checksFinished.type:
      return [{ kind: "ended", key: `checks:${event.payload.sha}`, at }];
    case sandboxReleased.type:
      return [{ kind: "released", at }];
    default:
      return [];
  }
}

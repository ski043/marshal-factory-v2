import type { ClockFact } from "@factory/core";
import { z } from "zod";
import { checksFinished, checksStarted, commandEnded, commandStarted, sandboxAttached, sandboxReleased, turnEnded, turnStarted } from "./factory";

const CLOCK_PAYLOADS = {
  [sandboxAttached.type]: z.object({}),
  [turnStarted.type]: z.object({ turn_id: turnStarted.payload.shape.turn_id }),
  [turnEnded.type]: z.object({ turn_id: turnEnded.payload.shape.turn_id }),
  [commandStarted.type]: z.object({ id: commandStarted.payload.shape.id }),
  [commandEnded.type]: z.object({ id: commandEnded.payload.shape.id }),
  [checksStarted.type]: z.object({ sha: checksStarted.payload.shape.sha }),
  [checksFinished.type]: z.object({ sha: checksFinished.payload.shape.sha }),
  [sandboxReleased.type]: z.object({ attempt: sandboxReleased.payload.shape.attempt }),
};

type ClockType = keyof typeof CLOCK_PAYLOADS;

export const CLOCK_TYPES = Object.keys(CLOCK_PAYLOADS) as ClockType[];

export const CLOCK_KEYS = [...new Set(Object.values(CLOCK_PAYLOADS).flatMap((payload) => Object.keys(payload.shape)))];

export type ClockEvent = { [T in ClockType]: { type: T; payload: z.infer<(typeof CLOCK_PAYLOADS)[T]> } }[ClockType];

const isClockType = (type: string): type is ClockType => Object.hasOwn(CLOCK_PAYLOADS, type);

export function clockEventOf(type: string, payload: unknown): ClockEvent | null {
  if (!isClockType(type)) return null;
  const parsed = CLOCK_PAYLOADS[type].safeParse(payload);
  return parsed.success ? ({ type, payload: parsed.data } as ClockEvent) : null;
}

export function clockFactsOf(event: ClockEvent, at: number, streamAttempt: number | null): { attempt: number | null; facts: ClockFact[] } {
  return { attempt: event.type === sandboxReleased.type ? event.payload.attempt : streamAttempt, facts: factsOf(event, at) };
}

function factsOf(event: ClockEvent, at: number): ClockFact[] {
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
  }
}

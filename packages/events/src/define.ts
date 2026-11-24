// Adapted from render-examples/software-factory (MIT, © 2026 Render Services, Inc.), app/events/catalog.ts@21ce196
import type { z } from "zod";

/** The kind of stream an event may be appended to. Only "turn" events can come from a driver's log line. */
export type StreamKind = "job" | "attempt" | "turn" | "delivery";

export interface EventSpec<T extends string = string, S extends z.ZodType = z.ZodType> {
  readonly type: T;
  readonly version: number;
  readonly stream: StreamKind;
  readonly payload: S;
}

export function defineEvent<T extends string, S extends z.ZodType>(stream: StreamKind, type: T, version: number, payload: S): EventSpec<T, S> {
  return { type, version, stream, payload };
}

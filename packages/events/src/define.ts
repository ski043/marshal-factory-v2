// Adapted from render-examples/software-factory (MIT, © 2026 Render Services, Inc.), app/events/catalog.ts@21ce196
import type { z } from "zod";

export type StreamKind = "job" | "attempt" | "turn" | "delivery" | "command" | "member" | "settings" | "repo";

export interface EventSpec<T extends string = string, S extends z.ZodType = z.ZodType, K extends StreamKind = StreamKind> {
  readonly type: T;
  readonly version: number;
  readonly stream: K;
  readonly payload: S;
}

export function defineEvent<K extends StreamKind, T extends string, S extends z.ZodType>(stream: K, type: T, version: number, payload: S): EventSpec<T, S, K> {
  return { type, version, stream, payload };
}

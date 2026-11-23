// Adapted from render-examples/software-factory (MIT, © 2026 Render Services, Inc.), app/db/projections.ts@21ce196
import type { Tx } from "./pool";
import type { LogEvent } from "./read";

/** A table kept from the log. It applies facts only: whether a move was allowed is decided before the append. */
export interface Projection {
  table: string;
  apply(tx: Tx, event: LogEvent): Promise<void>;
}

export const PROJECTIONS: readonly Projection[] = [];

export async function project(tx: Tx, event: LogEvent, projections = PROJECTIONS): Promise<void> {
  for (const projection of projections) await projection.apply(tx, event);
}

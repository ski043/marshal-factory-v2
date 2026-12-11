import { type HeartbeatName, SweepReading, type TickStep, TickSteps } from "@factory/core";
import { sql } from "drizzle-orm";
import type { Queryable } from "./pool";
import { heartbeats } from "./schema";

/** A tick is stored as its steps in order, since jsonb does not keep an object's key order. */
export type Beat = { name: "reconcile"; detail: TickStep[] } | { name: "sweep"; detail: SweepReading };

export async function recordHeartbeat(db: Queryable, beat: Beat, at: Date): Promise<void> {
  await db
    .insert(heartbeats)
    .values({ name: beat.name, at, detail: beat.detail })
    .onConflictDoUpdate({ target: heartbeats.name, set: { at, detail: beat.detail }, setWhere: sql`${heartbeats.at} <= ${at.toISOString()}::timestamptz` });
}

export interface Heartbeats {
  tick: { at: Date; steps: TickStep[] } | null;
  sweep: { at: Date; reading: SweepReading } | null;
}

export async function readHeartbeats(db: Queryable): Promise<Heartbeats> {
  const rows = new Map((await db.select().from(heartbeats)).map((row) => [row.name as HeartbeatName, row]));
  const tick = rows.get("reconcile");
  const steps = tick ? TickSteps.safeParse(tick.detail) : null;
  const sweep = rows.get("sweep");
  const reading = sweep ? SweepReading.safeParse(sweep.detail) : null;
  return {
    tick: tick && steps?.success ? { at: tick.at, steps: steps.data } : null,
    sweep: sweep && reading?.success ? { at: sweep.at, reading: reading.data } : null,
  };
}

import { z } from "zod";
import { attemptBranch } from "./branch";

export const STAGES = ["queued", "triage", "investigating", "implementing", "verifying", "pr", "waiting", "merged", "failed"] as const;
export const Stage = z.enum(STAGES);
export type Stage = z.infer<typeof Stage>;

export const FACTORY_CAUSES = ["resume", "conflict", "merged", "watchdog", "stop", "closed", "reclaim", "inferred", "changes", "ci_failed", "turn_failed"] as const;
export type FactoryCause = (typeof FACTORY_CAUSES)[number];
export const CAUSES = ["report", ...FACTORY_CAUSES] as const;
export const Cause = z.enum(CAUSES);
export type Cause = z.infer<typeof Cause>;

/** A factory move's id carries its cause as a prefix, so causeOf reads it back from the id alone. */
export const factoryEventId = (cause: FactoryCause, ...parts: (string | number)[]) => [cause, ...parts].join(":");

export function causeOf(eventId: string): Cause {
  const prefix = eventId.slice(0, eventId.indexOf(":"));
  return (FACTORY_CAUSES as readonly string[]).includes(prefix) ? (prefix as FactoryCause) : "report";
}

export const REPORTED_STAGES = ["triage", "investigating", "implementing", "verifying", "pr", "waiting", "failed"] as const;
const FROM_WORKING = { report: REPORTED_STAGES, watchdog: ["failed"], turn_failed: ["failed"], stop: ["failed"], merged: ["merged"], inferred: ["pr", "waiting"] } as const;

export const STAGE_TRANSITIONS: { readonly [From in Stage]: { readonly [C in Cause]?: readonly Stage[] } } = {
  queued: FROM_WORKING,
  triage: FROM_WORKING,
  investigating: FROM_WORKING,
  implementing: FROM_WORKING,
  verifying: FROM_WORKING,
  pr: {
    report: REPORTED_STAGES,
    conflict: ["implementing", "failed"],
    changes: ["implementing"],
    ci_failed: ["implementing"],
    stop: ["failed"],
    merged: ["merged"],
  },
  waiting: { report: REPORTED_STAGES, resume: ["queued"], closed: ["failed"], stop: ["failed"], merged: ["merged"] },
  merged: {},
  failed: { reclaim: ["queued"], merged: ["merged"] },
};

export const canTransition = (from: Stage, to: Stage, cause: Cause) => STAGE_TRANSITIONS[from][cause]?.includes(to) ?? false;

/** A turn's lines apply in seq order, which is the only order that holds when two followers' transactions overlap. */
export const reportMoveId = (turn: string, seq: number) => `report:${turn}:${seq}`;

function reportPlace(eventId: string | null): { turn: string; seq: number } | null {
  const match = eventId === null ? null : /^report:(.+):(\d+)$/.exec(eventId);
  return match ? { turn: match[1]!, seq: Number(match[2]) } : null;
}

function isStale(row: StageRow, move: StageMove): boolean {
  const last = reportPlace(row.stageEventId);
  const next = reportPlace(move.eventId);
  if (last && next && last.turn === next.turn) return next.seq < last.seq;
  return row.stageAt !== null && move.at < row.stageAt;
}

export type StageRow = { key: string; stage: Stage; stageAt: Date | null; attempt: number; stageEventId: string | null };
export type StageMove = { stage: Stage; at: Date; eventId: string; branch?: string };

/**
 * What to do with a stage move for a claimed job. A skip is ordering or a duplicate. A refusal is
 * a move the table forbids: the job keeps its stage, and the caller records why.
 */
export type StageVerdict =
  | { outcome: "apply"; cause: Cause }
  | { outcome: "skip"; cause: Cause; reason: "already applied" | "stale" | "earlier attempt" }
  | { outcome: "refuse"; cause: Cause; reason: string };

export function decideStage(row: StageRow, move: StageMove): StageVerdict {
  const cause = causeOf(move.eventId);
  if (row.stageEventId === move.eventId) return { outcome: "skip", cause, reason: "already applied" };
  if (isStale(row, move)) return { outcome: "skip", cause, reason: "stale" };
  if (move.branch && move.branch !== attemptBranch(row.key, row.attempt)) return { outcome: "skip", cause, reason: "earlier attempt" };
  if (!canTransition(row.stage, move.stage, cause)) {
    return { outcome: "refuse", cause, reason: `${row.stage} -> ${move.stage} (${cause}) is not in STAGE_TRANSITIONS` };
  }
  return { outcome: "apply", cause };
}

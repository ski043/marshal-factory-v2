import type { Stage } from "./stages";
import type { SettledWindow } from "./usage";

const DAY_MS = 24 * 3_600_000;

export interface RetentionPolicy {
  archiveAfterMs: number;
  pruneAfterMs: number;
}

export const RETENTION_SETTINGS = { archiveAfterDays: "FACTORY_ARCHIVE_AFTER_DAYS", retentionDays: "FACTORY_RETENTION_DAYS" } as const;

export const RETENTION_DEFAULT_DAYS = { archiveAfterDays: 7, retentionDays: 90 } as const;

export const RETENTION_MAX_DAYS = 3_650;

function days(env: Record<string, string | undefined>, name: keyof typeof RETENTION_SETTINGS): number {
  const raw = env[RETENTION_SETTINGS[name]];
  if (raw === undefined || raw === "") return RETENTION_DEFAULT_DAYS[name];
  const value = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(value) || value < 1 || value > RETENTION_MAX_DAYS) throw new RangeError(`${RETENTION_SETTINGS[name]} must be a whole number of days from 1 to ${RETENTION_MAX_DAYS}, not ${JSON.stringify(raw)}`);
  return value;
}

export function retentionPolicy(env: Record<string, string | undefined>): RetentionPolicy {
  return { archiveAfterMs: days(env, "archiveAfterDays") * DAY_MS, pruneAfterMs: days(env, "retentionDays") * DAY_MS };
}

export interface RetentionView {
  stage: Stage;
  stageAt: Date;
  stageEventId: string | null;
  archivedAt: Date | null;
  wakeAt: Date | null;
  needsPerson: boolean;
  settledAwake: readonly SettledWindow[] | null;
}

export type RetentionStep = { kind: "keep" } | { kind: "archive"; moveId: string } | { kind: "prune"; awake: readonly SettledWindow[] };

const KEEP: RetentionStep = { kind: "keep" };

export function retentionStep(job: RetentionView, now: Date, policy: RetentionPolicy): RetentionStep {
  if (job.wakeAt !== null || job.needsPerson) return KEEP;
  if (job.archivedAt !== null) return now.getTime() - job.archivedAt.getTime() >= policy.pruneAfterMs && job.settledAwake !== null ? { kind: "prune", awake: job.settledAwake } : KEEP;
  const finished = job.stage === "merged" || job.stage === "failed";
  if (!finished || job.stageEventId === null || now.getTime() - job.stageAt.getTime() < policy.archiveAfterMs) return KEEP;
  return { kind: "archive", moveId: job.stageEventId };
}

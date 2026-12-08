import { z } from "zod";
import { JobId } from "./ids";
import type { Stage } from "./stages";

export const STAGE_GROUPS = {
  active: { label: "Active", stages: ["queued", "triage", "investigating", "implementing", "verifying", "pr"], archived: false },
  waiting: { label: "Waiting", stages: ["waiting"], archived: false },
  merged: { label: "Merged", stages: ["merged"], archived: false },
  failed: { label: "Failed", stages: ["failed"], archived: false },
  archived: { label: "Archived", stages: ["merged", "failed"], archived: true },
} as const satisfies Record<string, { label: string; stages: readonly Stage[]; archived: boolean }>;

export type StageGroup = keyof typeof STAGE_GROUPS;
export const StageGroup = z.enum(Object.keys(STAGE_GROUPS) as [StageGroup, ...StageGroup[]]);

export const PERIOD_PRESETS = {
  "7d": { label: "Last 7 days" },
  "30d": { label: "Last 30 days" },
  month: { label: "This month" },
} as const;

export type PeriodPreset = keyof typeof PERIOD_PRESETS;
export const PeriodPreset = z.enum(Object.keys(PERIOD_PRESETS) as [PeriodPreset, ...PeriodPreset[]]);

export interface Period {
  from: Date;
  to: Date;
}

const DAY_MS = 86_400_000;

export function presetPeriod(preset: PeriodPreset, now: Date): Period {
  switch (preset) {
    case "7d":
      return { from: new Date(now.getTime() - 7 * DAY_MS), to: now };
    case "30d":
      return { from: new Date(now.getTime() - 30 * DAY_MS), to: now };
    case "month":
      return { from: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)), to: now };
  }
}

export const dayPeriod = (firstUtcDay: Date, lastUtcDayIncluded: Date): Period => ({ from: firstUtcDay, to: new Date(lastUtcDayIncluded.getTime() + DAY_MS) });

/** `claimedUs` is microseconds since the epoch, Postgres' own precision. */
export interface JobListCursor {
  claimedUs: string;
  id: JobId;
}

export const cursorText = (cursor: JobListCursor) => `${cursor.claimedUs}.${cursor.id}`;

export const JobListCursor = z
  .string()
  .regex(/^\d{1,17}\./)
  .transform((text, ctx) => {
    const dot = text.indexOf(".");
    const id = JobId.safeParse(text.slice(dot + 1));
    if (!id.success) {
      ctx.addIssue({ code: "custom", message: "expected <microseconds>.<job id>" });
      return z.NEVER;
    }
    return { claimedUs: text.slice(0, dot), id: id.data };
  });

import { dayPeriod, HARNESS_IDS, JobListCursor, type Period, PeriodPreset, presetPeriod, RepoFullName, Source, StageGroup } from "@factory/core";
import type { JobListFilter } from "@factory/db";
import { MODEL_MAX } from "@factory/events";
import { z } from "zod";

export type SearchParams = Record<string, string | string[] | undefined>;

const lenientParam = <T extends z.ZodType>(schema: T) => z.preprocess((value) => (Array.isArray(value) ? value[0] : value) || undefined, schema.optional()).catch(undefined);

const Day = z.iso.date();

const PeriodQuery = z.object({ period: lenientParam(z.union([PeriodPreset, z.literal("custom")])), from: lenientParam(Day), to: lenientParam(Day) });
type PeriodQuery = z.infer<typeof PeriodQuery>;

export type PeriodChoice = PeriodPreset | "custom" | "all";

function periodOf(query: PeriodQuery, now: Date, fallback: PeriodPreset | null): { choice: PeriodChoice; period: Period | null } {
  if (query.period === "custom" && query.from && query.to) {
    const [first, last] = [query.from, query.to].sort();
    return { choice: "custom", period: dayPeriod(new Date(`${first}T00:00:00Z`), new Date(`${last}T00:00:00Z`)) };
  }
  const preset = query.period === "custom" ? fallback : (query.period ?? fallback);
  return preset === null ? { choice: "all", period: null } : { choice: preset, period: presetPeriod(preset, now) };
}

const JobsQuery = z.object({
  stage: lenientParam(StageGroup),
  repo: lenientParam(RepoFullName),
  harness: lenientParam(z.enum(HARNESS_IDS)),
  model: lenientParam(z.string().max(MODEL_MAX)),
  source: lenientParam(Source),
  after: lenientParam(JobListCursor),
  ...PeriodQuery.shape,
});

export interface JobsView {
  filter: JobListFilter;
  after: JobListCursor | null;
  choice: PeriodChoice;
  readParams: URLSearchParams;
}

export function jobsViewOf(search: SearchParams, now: Date): JobsView {
  const query = JobsQuery.parse(search);
  const { choice, period } = periodOf(query, now, null);
  const readParams = new URLSearchParams();
  for (const key of ["stage", "repo", "harness", "model", "source", "period", "from", "to"] as const) {
    const value = query[key];
    if (value) readParams.set(key, value);
  }
  return {
    filter: {
      group: query.stage ?? null,
      repo: query.repo ?? null,
      harness: query.harness ?? null,
      model: query.model === undefined ? null : query.model === "default" ? { kind: "default" } : { kind: "named", model: query.model },
      source: query.source ?? null,
      activity: period,
    },
    after: query.after ?? null,
    choice,
    readParams,
  };
}

export const SPEND_DEFAULT_PERIOD: PeriodPreset = "30d";

export interface SpendView {
  choice: PeriodChoice;
  period: Period;
  from: string | undefined;
  to: string | undefined;
}

export function spendViewOf(search: SearchParams, now: Date): SpendView {
  const query = PeriodQuery.parse(search);
  const { choice, period } = periodOf(query, now, SPEND_DEFAULT_PERIOD);
  return { choice, period: period ?? presetPeriod(SPEND_DEFAULT_PERIOD, now), from: query.from, to: query.to };
}

import { z } from "zod";
import type { LoginState } from "./connect-login";
import type { ConnectionMethod, ProviderId } from "./harness";
import type { Source } from "./ids";
import type { BaseSnapshotPhase } from "./setup";
import { SWEEP_REASONS } from "./sweep";

export const HEALTH = { tickStaleMs: 3 * 60_000, sweepStaleMs: 25 * 60_000, sandboxWarnShare: 0.8 } as const;

export const HEARTBEAT_NAMES = ["reconcile", "sweep"] as const;
export type HeartbeatName = (typeof HEARTBEAT_NAMES)[number];

export const SweepReading = z.object({
  listed: z.number().int().nonnegative(),
  inGroup: z.number().int().nonnegative(),
  limit: z.number().int().positive().nullable(),
  swept: z.partialRecord(z.enum(SWEEP_REASONS), z.number().int().positive()),
});
export type SweepReading = z.infer<typeof SweepReading>;

export const TickStep = z.discriminatedUnion("state", [
  z.object({ name: z.string(), state: z.enum(["ran", "skipped"]) }),
  z.object({ name: z.string(), state: z.literal("failed"), error: z.string() }),
]);
export type TickStep = z.infer<typeof TickStep>;
export const TickSteps = z.array(TickStep);

const failure = (result: unknown): string | null =>
  typeof result === "object" && result !== null && "error" in result && typeof result.error === "string" ? result.error : null;

export function tickSteps(tick: Record<string, unknown>): TickStep[] {
  return Object.entries(tick).map(([name, result]): TickStep => {
    if (result === "not_this_minute") return { name, state: "skipped" };
    const error = failure(result);
    return error === null ? { name, state: "ran" } : { name, state: "failed", error };
  });
}

export type HookReading = "not_asked" | "no_app" | "here" | "elsewhere" | "missing" | "unknown";

export interface SourceReading {
  source: Source;
  last: { at: Date; event: string; verdict: string } | null;
  lastDay: number;
}

export interface ConnectionReading {
  provider: ProviderId;
  method: ConnectionMethod;
  updatedAt: Date;
  login: LoginState | null;
}

export interface WarmReading {
  repo: string;
  ready: boolean;
  newest: "building" | "ready" | "failed" | "gone";
}

export interface HealthReadings {
  sources: readonly SourceReading[];
  hook: HookReading;
  connections: readonly ConnectionReading[];
  serverKey: boolean;
  tick: { at: Date; steps: readonly TickStep[] } | null;
  sweep: { at: Date; reading: SweepReading } | null;
  base: BaseSnapshotPhase;
  warm: readonly WarmReading[];
}

export type HealthLevel = "ok" | "warn" | "error";
export const HEALTH_SECTIONS = ["sources", "connections", "sandboxes", "reconcile", "snapshots"] as const;
export type HealthSection = (typeof HEALTH_SECTIONS)[number];

export interface SectionHealth {
  level: HealthLevel;
  reasons: string[];
}

export type Health = Record<HealthSection, SectionHealth>;

type Finding = { level: Exclude<HealthLevel, "ok">; reason: string };

const RANK: Record<HealthLevel, number> = { ok: 0, warn: 1, error: 2 };

export const worstLevel = (levels: readonly HealthLevel[]): HealthLevel => levels.reduce<HealthLevel>((worst, level) => (RANK[level] > RANK[worst] ? level : worst), "ok");

const sectionOf = (findings: readonly (Finding | null)[]): SectionHealth => {
  const found = findings.filter((finding): finding is Finding => finding !== null);
  return { level: worstLevel(found.map((finding) => finding.level)), reasons: found.map((finding) => finding.reason) };
};

const warn = (reason: string): Finding => ({ level: "warn", reason });
const error = (reason: string): Finding => ({ level: "error", reason });
const minutes = (ms: number) => `${Math.floor(ms / 60_000)} minutes`;

const HOOK: Record<HookReading, Finding | null> = {
  not_asked: null,
  no_app: error("No GitHub App is set up, so GitHub delivers nothing."),
  here: null,
  elsewhere: error("The GitHub App sends its webhooks to another URL."),
  missing: error("The GitHub App has no webhook."),
  unknown: warn("GitHub did not answer, so the webhook state is unknown."),
};

function sources(r: HealthReadings): SectionHealth {
  const github = r.sources.find((source) => source.source === "github");
  return sectionOf([HOOK[r.hook], github?.last ? null : warn("GitHub has delivered nothing yet.")]);
}

function connections(r: HealthReadings): SectionHealth {
  return sectionOf([r.connections.length === 0 && !r.serverKey ? error("No harness is connected and Claude has no server key, so no job can run.") : null]);
}

function sandboxes(r: HealthReadings): SectionHealth {
  if (!r.sweep) return sectionOf([warn("No sweep has recorded a sandbox count yet.")]);
  const { inGroup, limit } = r.sweep.reading;
  if (limit === null) return sectionOf([]);
  if (inGroup >= limit) return sectionOf([error(`${inGroup} live sandboxes fill the group's limit of ${limit}, so new turns wait.`)]);
  return sectionOf([inGroup >= Math.ceil(limit * HEALTH.sandboxWarnShare) ? warn(`${inGroup} of the group's ${limit} sandboxes are live.`) : null]);
}

function reconcile(r: HealthReadings, now: Date): SectionHealth {
  if (!r.tick) return sectionOf([error("Reconcile has never recorded a tick. Check the factory-reconcile cron job on Render.")]);
  const tickAge = now.getTime() - r.tick.at.getTime();
  const sweepAge = r.sweep ? now.getTime() - r.sweep.at.getTime() : null;
  return sectionOf([
    tickAge > HEALTH.tickStaleMs ? warn(`The last tick was ${minutes(tickAge)} ago.`) : null,
    ...r.tick.steps.map((step) => (step.state === "failed" ? warn(`The ${step.name} step failed: ${step.error}`) : null)),
    sweepAge === null ? warn("No sweep has run yet.") : sweepAge > HEALTH.sweepStaleMs ? warn(`The last sweep was ${minutes(sweepAge)} ago.`) : null,
  ]);
}

const BASE: Record<BaseSnapshotPhase, Finding | null> = {
  ready: null,
  building: warn("The base snapshot is building. Jobs wait for it."),
  not_started: warn("No base snapshot is built yet. Jobs wait for it."),
  failed: error("The last base snapshot build failed. Reconcile tries again."),
  exhausted: error("Three base snapshot builds failed in a row. Build it again from the dashboard home."),
};

function snapshots(r: HealthReadings): SectionHealth {
  const failedWarm = r.warm.filter((repo) => !repo.ready && repo.newest === "failed").map((repo) => repo.repo);
  return sectionOf([BASE[r.base], failedWarm.length > 0 ? warn(`The warm snapshot build failed for ${failedWarm.join(", ")}. Jobs there start from the base.`) : null]);
}

export function healthOf(readings: HealthReadings, now: Date): Health {
  return { sources: sources(readings), connections: connections(readings), sandboxes: sandboxes(readings), reconcile: reconcile(readings, now), snapshots: snapshots(readings) };
}

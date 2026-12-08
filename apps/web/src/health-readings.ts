import { baseSnapshotPhase, type HealthReadings, type HookReading, loginStateAt, type SourceReading } from "@factory/core";
import { deliveriesBySource, latestLogins, listConnections, newestBaseSnapshotOverview, readHeartbeats, warmSnapshotOverviews } from "@factory/db";
import { authConfig } from "./auth";
import { storedApp } from "./github/app";
import { readHookState } from "./github/hook-state";
import { db } from "./services";

const SOURCES_WITH_RECEIVER = ["github"] as const;

async function hookReading(): Promise<HookReading> {
  try {
    const app = await storedApp();
    if (!app) return "no_app";
    return (await readHookState(app, new URL(authConfig(process.env).baseURL).origin)).kind;
  } catch {
    return "unknown";
  }
}

export async function healthReadings(now: Date, { askGitHub }: { askGitHub: boolean }): Promise<HealthReadings> {
  const q = db().db;
  const [deliveries, connections, logins, beats, base, hook] = await Promise.all([
    deliveriesBySource(q, now),
    listConnections(q),
    latestLogins(q),
    readHeartbeats(q),
    newestBaseSnapshotOverview(q),
    askGitHub ? hookReading() : ("not_asked" as const),
  ]);
  const warm = await warmSnapshotOverviews(q, base?.newest ?? null);
  const delivered: SourceReading[] = deliveries.map(({ source, last, lastDay }) => ({ source, last: { at: last.at, event: last.event, verdict: last.verdict }, lastDay }));
  const quiet: SourceReading[] = SOURCES_WITH_RECEIVER.filter((source) => !delivered.some((d) => d.source === source)).map((source) => ({ source, last: null, lastDay: 0 }));
  const loginOf = new Map(logins.map((login) => [login.provider, loginStateAt(login, now)]));
  return {
    sources: [...delivered, ...quiet],
    hook,
    connections: connections.map((c) => ({ provider: c.provider, method: c.method, updatedAt: c.updatedAt, login: loginOf.get(c.provider) ?? null })),
    serverKey: Boolean(process.env.ANTHROPIC_API_KEY),
    tick: beats.tick,
    sweep: beats.sweep,
    base: baseSnapshotPhase(base?.state ?? null),
    warm: warm.map((w) => ({ repo: w.repo, ready: w.ready !== null, newest: w.newest.status })),
  };
}

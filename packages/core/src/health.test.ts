import { describe, expect, test } from "bun:test";
import { HEALTH, type HealthReadings, healthOf, tickSteps, worstLevel } from "./health";

const NOW = new Date("2026-12-08T12:00:00Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms);

const HEALTHY: HealthReadings = {
  sources: [{ source: "github", last: { at: ago(60_000), event: "issues.labeled", verdict: "filing 7" }, lastDay: 4 }],
  hook: "here",
  connections: [{ provider: "codex", method: "api_key", updatedAt: ago(86_400_000), login: null }],
  serverKey: true,
  tick: { at: ago(30_000), steps: [{ name: "kicks", state: "ran" }, { name: "sweep", state: "skipped" }] },
  sweep: { at: ago(5 * 60_000), reading: { listed: 3, inGroup: 2, limit: 10, swept: {} } },
  base: "ready",
  warm: [{ repo: "acme/web", ready: true, newest: "ready" }],
};

const levels = (readings: HealthReadings) => Object.fromEntries(Object.entries(healthOf(readings, NOW)).map(([section, health]) => [section, health.level]));

describe("healthOf", () => {
  test("a factory that ticks, sweeps, has a key and a ready base is ok everywhere, with no reasons", () => {
    const health = healthOf(HEALTHY, NOW);
    expect(levels(HEALTHY)).toEqual({ sources: "ok", connections: "ok", sandboxes: "ok", reconcile: "ok", snapshots: "ok" });
    expect(Object.values(health).flatMap((section) => section.reasons)).toEqual([]);
  });

  test("a tick older than 3 minutes and a sweep older than 25 minutes warn, and exactly at the threshold do not", () => {
    expect(levels({ ...HEALTHY, tick: { at: ago(HEALTH.tickStaleMs), steps: [] } }).reconcile).toBe("ok");
    const stale = { ...HEALTHY, tick: { at: ago(HEALTH.tickStaleMs + 1), steps: [] }, sweep: { ...HEALTHY.sweep!, at: ago(HEALTH.sweepStaleMs + 60_000) } };
    expect(healthOf(stale, NOW).reconcile).toEqual({ level: "warn", reasons: ["The last tick was 3 minutes ago.", "The last sweep was 26 minutes ago."] });
  });

  test("a factory whose reconcile never ticked is an error, and a failed step warns with its message", () => {
    expect(healthOf({ ...HEALTHY, tick: null }, NOW).reconcile.level).toBe("error");
    const failed = { ...HEALTHY, tick: { at: ago(0), steps: [{ name: "sweep", state: "failed" as const, error: "Render 500" }] } };
    expect(healthOf(failed, NOW).reconcile).toEqual({ level: "warn", reasons: ["The sweep step failed: Render 500"] });
  });

  test("sandboxes warn from 80% of the group's limit and are an error at it; an unknown limit is ok", () => {
    const at = (inGroup: number, limit: number | null) => levels({ ...HEALTHY, sweep: { at: ago(0), reading: { listed: inGroup + 5, inGroup, limit, swept: {} } } }).sandboxes;
    expect([at(7, 10), at(8, 10), at(10, 10), at(12, 10), at(50, null)]).toEqual(["ok", "warn", "error", "error", "ok"]);
    expect(levels({ ...HEALTHY, sweep: null }).sandboxes).toBe("warn");
  });

  test("a webhook pointed elsewhere or missing is an error, an unreadable one warns, and a member's unread hook judges deliveries only", () => {
    expect(["here", "no_app", "elsewhere", "missing", "unknown"].map((hook) => levels({ ...HEALTHY, hook: hook as HealthReadings["hook"] }).sources)).toEqual(["ok", "error", "error", "error", "warn"]);
    expect(levels({ ...HEALTHY, hook: "not_asked" }).sources).toBe("ok");
    expect(healthOf({ ...HEALTHY, hook: "not_asked", sources: [{ source: "github", last: null, lastDay: 0 }] }, NOW).sources).toEqual({ level: "warn", reasons: ["GitHub has delivered nothing yet."] });
  });

  test("a quiet day is not a problem: a GitHub delivery older than 24 hours is still ok", () => {
    expect(levels({ ...HEALTHY, sources: [{ source: "github", last: { at: ago(3 * 86_400_000), event: "push", verdict: "no job" }, lastDay: 0 }] }).sources).toBe("ok");
  });

  test("no connection and no server key is an error; either one alone is ok", () => {
    expect(levels({ ...HEALTHY, connections: [], serverKey: false }).connections).toBe("error");
    expect(levels({ ...HEALTHY, connections: [], serverKey: true }).connections).toBe("ok");
    expect(levels({ ...HEALTHY, serverKey: false }).connections).toBe("ok");
  });

  test("a failed or exhausted base is an error, a missing or building one warns, and a warm build that failed with nothing ready warns", () => {
    expect((["ready", "building", "not_started", "failed", "exhausted"] as const).map((base) => levels({ ...HEALTHY, base }).snapshots)).toEqual(["ok", "warn", "warn", "error", "error"]);
    expect(levels({ ...HEALTHY, warm: [{ repo: "acme/web", ready: true, newest: "failed" }] }).snapshots, "an older ready snapshot still serves").toBe("ok");
    expect(healthOf({ ...HEALTHY, warm: [{ repo: "acme/web", ready: false, newest: "failed" }] }, NOW).snapshots.level).toBe("warn");
  });
});

describe("tickSteps", () => {
  test("reads each stored step as ran, skipped or failed, in the tick's order", () => {
    expect(tickSteps({ kicks: { due: 0, kicked: 0, lagMs: null }, sweep: { error: "Render 500" }, poll: "not_this_minute" })).toEqual([
      { name: "kicks", state: "ran" },
      { name: "sweep", state: "failed", error: "Render 500" },
      { name: "poll", state: "skipped" },
    ]);
  });
});

test("worstLevel picks the most severe level, and ok for none", () => {
  expect([worstLevel([]), worstLevel(["ok", "warn"]), worstLevel(["warn", "error", "ok"])]).toEqual(["ok", "warn", "error"]);
});

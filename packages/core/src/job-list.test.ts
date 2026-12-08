import { describe, expect, test } from "bun:test";
import { dayPeriod, presetPeriod, STAGE_GROUPS } from "./job-list";
import { STAGES } from "./stages";

describe("STAGE_GROUPS", () => {
  test("every stage is in exactly one group of live jobs, and the archived group holds the stages retention archives", () => {
    const groups = Object.values(STAGE_GROUPS);
    expect(groups.filter((g) => !g.archived).flatMap((g) => g.stages).sort()).toEqual([...STAGES].sort());
    expect(groups.filter((g) => g.archived).flatMap((g) => g.stages)).toEqual(["merged", "failed"]);
  });
});

describe("presetPeriod", () => {
  const now = new Date("2026-12-08T15:30:00Z");

  test("the rolling presets end now", () => {
    expect(presetPeriod("7d", now)).toEqual({ from: new Date("2026-12-01T15:30:00Z"), to: now });
    expect(presetPeriod("30d", now)).toEqual({ from: new Date("2026-11-08T15:30:00Z"), to: now });
  });

  test("this month starts at midnight UTC on the first", () => {
    expect(presetPeriod("month", now)).toEqual({ from: new Date("2026-12-01T00:00:00Z"), to: now });
  });
});

describe("dayPeriod", () => {
  test("includes the whole last day", () => {
    expect(dayPeriod(new Date("2026-12-01"), new Date("2026-12-01"))).toEqual({ from: new Date("2026-12-01T00:00:00Z"), to: new Date("2026-12-02T00:00:00Z") });
  });
});

import { describe, expect, test } from "bun:test";
import { JobId } from "./ids";
import { kickKey, WAKE_REKICK_MS, wakeKick } from "./dispatch";

describe("wakeKick", () => {
  const job = JobId.parse("dashboard:j1");
  const wakeAt = new Date("2026-11-26T10:00:00Z");
  const key = (minutesLate: number) => kickKey(job, wakeKick(wakeAt, new Date(wakeAt.getTime() + minutesLate * 60_000)));

  test("every tick within 15 min of a wake gives one key, so overlapping ticks start one reactor", () => {
    expect(new Set([0, 1, 2, 14].map(key))).toEqual(new Set([`advanceJob:${job}:wake:${wakeAt.getTime()}`]));
  });

  test("a wake still due 15 min on gets a new key, so a reactor that failed for good is started again", () => {
    expect(key(WAKE_REKICK_MS / 60_000)).toBe(`advanceJob:${job}:wake:${wakeAt.getTime()}+1`);
    expect(key(31)).toBe(`advanceJob:${job}:wake:${wakeAt.getTime()}+2`);
  });
});

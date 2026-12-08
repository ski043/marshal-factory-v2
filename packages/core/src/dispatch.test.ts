import { describe, expect, test } from "bun:test";
import { JobId } from "./ids";
import { hintKick, kickKey, localWorkflowsRequested, WAKE_REKICK_MS, wakeKick, watchHintKick } from "./dispatch";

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

describe("watchHintKick", () => {
  test("a watched merge's hints start one run per 30 s, where an open PR's start one per 5 s", () => {
    const job = JobId.parse("dashboard:j1");
    const at = (seconds: number) => new Date(Date.UTC(2026, 10, 27, 10, 0, seconds));
    const keys = (kick: (now: Date) => ReturnType<typeof hintKick>) => new Set(Array.from({ length: 60 }, (_, s) => kickKey(job, kick(at(s))))).size;
    expect(keys(watchHintKick), "a push to main every second for a minute").toBe(2);
    expect(keys(hintKick)).toBe(12);
  });
});

test.each([
  [{ RENDER_USE_LOCAL_DEV: "true" }, true],
  [{ RENDER_USE_LOCAL_DEV: "true", RENDER: "true" }, false],
  [{}, false],
])("local workflows are requested for %p: %p", (env, expected) => {
  expect(localWorkflowsRequested(env)).toBe(expected);
});

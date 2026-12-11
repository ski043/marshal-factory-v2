import { describe, expect, test } from "bun:test";
import { awakeSeconds, awakeWindows, type ClockFact, type ClockKey, clockWith, computeSeconds, meteringOf, modelSpendOf, NO_SANDBOX_CLOCK, reportedTokens, type SandboxClock, settledAwake, type TurnTokens } from "./usage";

const tokens: TurnTokens = { input: 1200, output: 300, cacheRead: 50, cacheWrite: 0 };
const MIN = 60_000;
const TAIL = 15 * MIN;
const clockOf = (facts: ClockFact[]): SandboxClock => facts.reduce(clockWith, NO_SANDBOX_CLOCK);
const turn = (key: ClockKey, from: number, to: number | null): ClockFact[] => [{ kind: "began", key, at: from, sandbox: "job" }, ...(to === null ? [] : [{ kind: "ended" as const, key, at: to }])];

describe("meteringOf", () => {
  test("a cost wins and keeps the tokens, tokens alone show as tokens, and nothing is not metered", () => {
    expect(meteringOf({ costUsd: 0.42, tokens, unmetered: false })).toEqual({ kind: "cost", usd: 0.42, tokens });
    expect(meteringOf({ costUsd: 0, tokens: null, unmetered: false })).toEqual({ kind: "cost", usd: 0, tokens: null });
    expect(meteringOf({ costUsd: null, tokens, unmetered: false })).toEqual({ kind: "tokens", tokens });
    expect(meteringOf({ costUsd: null, tokens: null, unmetered: false })).toEqual({ kind: "not_metered" });
  });

  test("an unmetered turn drops its price and shows its tokens, or nothing", () => {
    expect(meteringOf({ costUsd: 0.42, tokens, unmetered: true })).toEqual({ kind: "tokens", tokens });
    expect(meteringOf({ costUsd: 0.42, tokens: null, unmetered: true })).toEqual({ kind: "not_metered" });
  });

  test("the driver's all-zero tokens mean the harness reported none", () => {
    expect(reportedTokens({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })).toBeNull();
    expect(reportedTokens(tokens)).toEqual(tokens);
  });
});

describe("modelSpendOf", () => {
  test("sums prices and tokens, and counts only turns that ran to their end without usage as not metered", () => {
    const spend = modelSpendOf([
      { metering: { kind: "cost", usd: 0.1, tokens }, ran: true },
      { metering: { kind: "cost", usd: 0.2, tokens: null }, ran: true },
      { metering: { kind: "tokens", tokens }, ran: true },
      { metering: { kind: "not_metered" }, ran: true },
      { metering: { kind: "not_metered" }, ran: false },
    ]);
    expect(spend).toEqual({ usd: 0.3, tokens: { input: 2400, output: 600, cacheRead: 100, cacheWrite: 0 }, unpricedTokens: tokens, unmeteredTurns: 1 });
  });

  test("no priced turn leaves the price unknown rather than zero", () => {
    expect(modelSpendOf([{ metering: { kind: "tokens", tokens }, ran: true }]).usd).toBeNull();
  });
});

describe("computeSeconds", () => {
  const t0 = Date.parse("2026-12-08T10:00:00Z");

  test("a finished turn keeps its sandbox awake for the idle tail after it", () => {
    expect(computeSeconds(clockOf(turn("turn:a", t0, t0 + 5 * MIN)), t0 + 60 * MIN)).toBe((5 * MIN + TAIL) / 1000);
  });

  test("overlapping work counts once, and a gap longer than the tail is asleep", () => {
    const clock = clockOf([...turn("turn:a", t0, t0 + 10 * MIN), ...turn("command:c", t0 + 20 * MIN, t0 + 21 * MIN), ...turn("turn:b", t0 + 60 * MIN, t0 + 70 * MIN)]);
    expect(computeSeconds(clock, t0 + 120 * MIN)).toBe((36 * MIN + 25 * MIN) / 1000);
  });

  test("running work and the tail stop at now", () => {
    expect(computeSeconds(clockOf(turn("turn:a", t0, null)), t0 + 7 * MIN)).toBe((7 * MIN) / 1000);
    expect(computeSeconds(clockOf(turn("turn:a", t0, t0 + MIN)), t0 + 3 * MIN)).toBe((3 * MIN) / 1000);
  });

  test("termination cuts the tail", () => {
    const clock = clockOf([...turn("turn:a", t0, t0 + 5 * MIN), { kind: "released", at: t0 + 6 * MIN }]);
    expect(computeSeconds(clock, t0 + 60 * MIN)).toBe((6 * MIN) / 1000);
  });

  test("a checks run is its own sandbox: it adds its length with no tail, even while the job sandbox is awake", () => {
    const clock = clockOf([...turn("turn:a", t0, t0 + 10 * MIN), { kind: "began", key: "checks:abc", at: t0 + 2 * MIN, sandbox: "checks" }, { kind: "ended", key: "checks:abc", at: t0 + 4 * MIN }]);
    expect(computeSeconds(clock, t0 + 60 * MIN)).toBe((25 * MIN + 2 * MIN) / 1000);
  });

  test("a replayed start keeps the first one, and an end with no start is ignored", () => {
    const clock = clockOf([...turn("turn:a", t0, null), { kind: "began", key: "turn:a", at: t0 + 30 * MIN, sandbox: "job" }, { kind: "ended", key: "turn:a", at: t0 + 40 * MIN }, { kind: "ended", key: "turn:x", at: t0 }]);
    expect(computeSeconds(clock, t0 + 120 * MIN)).toBe((55 * MIN) / 1000);
  });

  test("a period that starts mid-clock counts only the awake time after its start", () => {
    const clock = clockOf([...turn("turn:a", t0, t0 + 10 * MIN), { kind: "began", key: "checks:abc", at: t0 + 2 * MIN, sandbox: "checks" }, { kind: "ended", key: "checks:abc", at: t0 + 4 * MIN }]);
    expect(awakeSeconds(awakeWindows(clock), t0 + 60 * MIN, t0 + 3 * MIN)).toBe((22 * MIN + MIN) / 1000);
    expect(awakeSeconds(awakeWindows(clock), t0 + 60 * MIN, t0 + 30 * MIN), "the tail ended before the period").toBe(0);
    expect(awakeSeconds(awakeWindows(clock), t0 + 20 * MIN, t0 + 15 * MIN), "a period that ends early cuts the tail").toBe((5 * MIN) / 1000);
  });

  test("an empty clock is zero", () => {
    expect(computeSeconds(NO_SANDBOX_CLOCK, t0)).toBe(0);
  });
});

describe("awakeWindows", () => {
  const t0 = Date.parse("2026-12-08T10:00:00Z");

  test("a running turn is one open window that swallows later work, and only the reader's now grows its seconds", () => {
    const windows = awakeWindows(clockOf([...turn("turn:a", t0, null), ...turn("command:c", t0 + 2 * MIN, t0 + 3 * MIN)]));
    expect(windows).toEqual([{ from: t0, to: null }]);
    expect([awakeSeconds(windows, t0 + 5 * MIN), awakeSeconds(windows, t0 + 6 * MIN)]).toEqual([300, 360]);
  });

  test("the tail and the release are applied to the windows, so a released attempt's seconds stop growing", () => {
    const windows = awakeWindows(clockOf([...turn("turn:a", t0, null), { kind: "began", key: "checks:abc", at: t0 + 30 * MIN, sandbox: "checks" }, { kind: "released", at: t0 + 10 * MIN }]));
    expect(windows, "the checks run began after the release").toEqual([{ from: t0, to: t0 + 10 * MIN }]);
    expect(awakeSeconds(windows, t0 + 600 * MIN)).toBe(600);
  });
});

describe("settledAwake", () => {
  const t0 = Date.parse("2026-12-08T10:00:00Z");

  test("the windows once every span ended or was released, and null while one is open", () => {
    const ended = [{ from: t0, to: t0 + MIN }];
    expect(settledAwake(ended)).toEqual(ended);
    expect(settledAwake([])).toEqual([]);
    expect(settledAwake([...ended, { from: t0 + 2 * MIN, to: null }])).toBeNull();
  });
});

import { expect, test } from "bun:test";
import { computeText, formatTokens, meteringText, modelSpendText } from "./format";

const tokens = { input: 12_000, output: 300, cacheRead: 0, cacheWrite: 0 };

test("a turn shows its price, its tokens when it has no price, or not metered", () => {
  expect(meteringText({ kind: "cost", usd: 0.5, tokens: null })).toEqual({ text: "$0.50", title: null });
  expect(meteringText({ kind: "tokens", tokens }).text).toBe("12.3k tokens");
  expect(meteringText({ kind: "tokens", tokens }).title).toContain("12,000 in, 300 out");
  expect(meteringText({ kind: "not_metered" }).text).toBe("not metered");
});

test("a job's model spend shows a price, tokens, or not metered, and is 'No cost yet' before any turn ran", () => {
  expect(modelSpendText({ usd: 0.004, tokens, unpricedTokens: null, unmeteredTurns: 0 })).toEqual({ text: "$0.0040", title: "12,000 in, 300 out, 0 cache read, 0 cache write" });
  expect(modelSpendText({ usd: null, tokens, unpricedTokens: tokens, unmeteredTurns: 0 }).text).toBe("12.3k tokens");
  expect(modelSpendText({ usd: null, tokens: null, unpricedTokens: null, unmeteredTurns: 2 }).text).toBe("not metered");
  expect(modelSpendText({ usd: null, tokens: null, unpricedTokens: null, unmeteredTurns: 0 }).text).toBe("No cost yet");
});

test("a job that mixes priced, token-only and unmetered turns shows every part in its text", () => {
  const unpricedTokens = { input: 4_000, output: 100, cacheRead: 0, cacheWrite: 0 };
  expect(modelSpendText({ usd: 0.12, tokens, unpricedTokens, unmeteredTurns: 0 }).text).toBe("$0.12 + 4.1k tokens");
  expect(modelSpendText({ usd: 0.12, tokens: null, unpricedTokens: null, unmeteredTurns: 2 }).text).toBe("$0.12 + 2 turns not metered");
  expect(modelSpendText({ usd: null, tokens: unpricedTokens, unpricedTokens, unmeteredTurns: 1 }).text).toBe("4.1k tokens + 1 turn not metered");
});

test("compute is labeled as an estimate, and less than a cent reads <$0.01", () => {
  expect(computeText(3600).text).toBe("~$0.16 compute");
  expect(computeText(3600).title).toStartWith("Estimate:");
  expect(computeText(29).text).toBe("<$0.01 compute");
  expect(computeText(228).text, "$0.01 at the 0.158 rate").toBe("~$0.01 compute");
});

test("token counts read k up to 999.9k and roll over to M", () => {
  expect(formatTokens(840)).toBe("840");
  expect(formatTokens(999_949)).toBe("999.9k");
  expect(formatTokens(999_950)).toBe("1.0M");
  expect(formatTokens(999_999)).toBe("1.0M");
  expect(formatTokens(4_100_000)).toBe("4.1M");
});

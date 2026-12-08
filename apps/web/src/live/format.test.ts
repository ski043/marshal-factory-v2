import { expect, test } from "bun:test";
import { computeText, formatTokens, meteringText, modelSpendText } from "./format";

const tokens = { input: 12_000, output: 300, cacheRead: 0, cacheWrite: 0 };

test("a turn shows its price, its tokens when it has no price, or not metered", () => {
  expect(meteringText({ kind: "cost", usd: 0.5, tokens: null })).toEqual({ text: "$0.50", title: null });
  expect(meteringText({ kind: "tokens", tokens }).text).toBe("12.3k tokens");
  expect(meteringText({ kind: "tokens", tokens }).title).toContain("12,000 in, 300 out");
  expect(meteringText({ kind: "not_metered" }).text).toBe("not metered");
});

test("a job's model spend prefers a price, then tokens, then not metered, and is 'No cost yet' before any turn ran", () => {
  expect(modelSpendText({ usd: 0.004, tokens, unmeteredTurns: 1 })).toEqual({ text: "$0.0040", title: "12,000 in, 300 out, 0 cache read, 0 cache write. 1 turn not metered" });
  expect(modelSpendText({ usd: null, tokens, unmeteredTurns: 0 }).text).toBe("12.3k tokens");
  expect(modelSpendText({ usd: null, tokens: null, unmeteredTurns: 2 }).text).toBe("not metered");
  expect(modelSpendText({ usd: null, tokens: null, unmeteredTurns: 0 }).text).toBe("No cost yet");
});

test("compute is labeled as an estimate", () => {
  expect(computeText(3600).text).toBe("~$0.16 compute");
  expect(computeText(3600).title).toStartWith("Estimate:");
  expect(formatTokens(840)).toBe("840");
  expect(formatTokens(4_100_000)).toBe("4.1M");
});

import { expect, test } from "bun:test";
import { costText } from "./format";

test("a null cost is 'No cost yet' for Claude and 'Cost unknown' for a harness without a ledger", () => {
  expect(costText(null, "claude")).toBe("No cost yet");
  expect(costText(null, "codex")).toBe("Cost unknown");
  expect(costText(0.5, "grok")).toBe("$0.50");
});

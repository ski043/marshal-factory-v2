import { describe, expect, test } from "bun:test";
import { turnPrompt } from "./prompts";
import { TURN_KINDS } from "./turns";

describe("turnPrompt", () => {
  test.each([...TURN_KINDS])("a %s turn names both factory tools and carries the task", (kind) => {
    const prompt = turnPrompt(kind, "Fix the price formatter");
    expect(prompt).toContain("report_stage");
    expect(prompt).toContain("request_pr");
    expect(prompt.endsWith("Fix the price formatter")).toBe(true);
  });
});

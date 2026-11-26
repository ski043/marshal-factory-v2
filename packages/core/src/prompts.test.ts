import { describe, expect, test } from "bun:test";
import { composeTurnPrompt, ORIGIN_TASK_MAX, turnPrompt } from "./prompts";
import { TURN_KINDS } from "./turns";

describe("turnPrompt", () => {
  test.each([...TURN_KINDS])("a %s turn names both factory tools and carries the task", (kind) => {
    const prompt = turnPrompt(kind, "Fix the price formatter");
    expect(prompt).toContain("report_stage");
    expect(prompt).toContain("request_pr");
    expect(prompt.endsWith("Fix the price formatter")).toBe(true);
  });
});

describe("composeTurnPrompt", () => {
  const job = { task: "Say the secret word: pineapple.\nThen stop.", branch: "factory/d-abc" };

  test("a turn 2 prompt carries the message, then the origin block with the task, the branch and git status first", () => {
    const prompt = composeTurnPrompt({ kind: "steer", message: "what was the word?", job });
    expect(prompt.startsWith("what was the word?\n\n")).toBe(true);
    expect(prompt).toContain("> Say the secret word: pineapple.\n> Then stop.");
    expect(prompt).toContain("factory/d-abc");
    expect(prompt).toContain("git status and git log first");
  });

  test("a task longer than the origin budget is clipped, so the prompt stays bounded", () => {
    const prompt = composeTurnPrompt({ kind: "steer", message: "go on", job: { ...job, task: "x".repeat(ORIGIN_TASK_MAX * 3) } });
    expect(prompt.length).toBeLessThan(ORIGIN_TASK_MAX + 600);
    expect(prompt).toContain("x…");
  });

  test("a cut that would split a surrogate pair drops the whole character", () => {
    const task = `${"x".repeat(ORIGIN_TASK_MAX - 2)}😀tail`;
    const prompt = composeTurnPrompt({ kind: "steer", message: "go on", job: { ...job, task } });
    expect(prompt).toContain(`${"x".repeat(ORIGIN_TASK_MAX - 2)}…`);
    expect(prompt).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });
});

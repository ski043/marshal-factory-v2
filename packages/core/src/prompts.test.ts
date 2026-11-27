import { describe, expect, test } from "bun:test";
import { MESSAGE_TEXT_MAX } from "./controls";
import { composeTurnPrompt, ORIGIN_TASK_MAX, steerPrompt, turnPrompt } from "./prompts";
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

  test("a turn 2 prompt is framed like a steer prompt inside a turn, then carries the origin block with the task, the branch and git status first", () => {
    const prompt = composeTurnPrompt({ kind: "steer", message: "what was the word?", job });
    expect(prompt.startsWith(`${steerPrompt(["what was the word?"])}\n\n`), "a steer turn reads the same as a steer prompt, so the agent continues its task").toBe(true);
    expect(prompt).toContain("> Say the secret word: pineapple.\n> Then stop.");
    expect(prompt).toContain("factory/d-abc");
    expect(prompt).toContain("git status and git log first");
  });

  test("a task longer than the origin budget is clipped, so the prompt stays bounded", () => {
    const prompt = composeTurnPrompt({ kind: "steer", message: "go on", job: { ...job, task: "x".repeat(ORIGIN_TASK_MAX * 3) } });
    expect(prompt.length).toBeLessThan(ORIGIN_TASK_MAX + 1_000);
    expect(prompt).toContain("x…");
  });

  test("a cut that would split a surrogate pair drops the whole character", () => {
    const task = `${"x".repeat(ORIGIN_TASK_MAX - 2)}😀tail`;
    const prompt = composeTurnPrompt({ kind: "steer", message: "go on", job: { ...job, task } });
    expect(prompt).toContain(`${"x".repeat(ORIGIN_TASK_MAX - 2)}…`);
    expect(prompt).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });

  test("an answer prompt quotes the question, the options, the chosen option and the note, then the origin block", () => {
    const question = { source: "agent", text: "Which name?", options: ["max_items", "limit"] } as const;
    const prompt = composeTurnPrompt({ kind: "answer", question, answer: { option: 0, text: "and update the docs" }, job });
    expect(prompt).toStartWith("Your question:\n> Which name?\nOptions you offered: 1. max_items  2. limit\nAnswer: option 1 (max_items), with this note:\n> and update the docs\n\n");
    expect(prompt).toContain("factory/d-abc");
    expect(prompt).toEndWith("report waiting with one more concrete question.");
    expect(composeTurnPrompt({ kind: "answer", question, answer: { option: null, text: "neither, use cap" }, job })).toContain("Answer:\n> neither, use cap");
  });
});

test("a newline-heavy message and task at their limits still compose a steer turn prompt that fits the turn input", () => {
  const lines = (n: number) => "a\n".repeat(n / 2);
  const prompt = composeTurnPrompt({ kind: "steer", message: lines(MESSAGE_TEXT_MAX), job: { task: lines(ORIGIN_TASK_MAX), branch: "factory/d-abc" } });
  expect(turnPrompt("steer", prompt).length, "TASK_MAX in @factory/events is TEXT_MAX (16000) less the longest wrapper").toBeLessThan(15_000);
  expect(prompt).toContain("git status and git log first");
});

describe("steerPrompt", () => {
  test("merged steers are quoted in the order they were sent, after the frame that says to continue", () => {
    const prompt = steerPrompt(["Also add a README.", "Use two spaces,\nnot tabs."]);
    expect(prompt.startsWith("The owner sent you a message while you were working.")).toBe(true);
    expect(prompt.endsWith("The owner's messages, in the order they were sent:\n> Also add a README.\n\n> Use two spaces,\n> not tabs.")).toBe(true);
  });
});

import { expect, test } from "bun:test";
import { ANSWER_TEXT_MAX, parseAnswer } from "./questions";

const question = { options: ["max_items", "limit", "cap"] };

test.each([
  ["2", { option: 1, text: "" }],
  ["2.", { option: 1, text: "" }],
  ["3) because it is short", { option: 2, text: "because it is short" }],
  ["2 is close, but call it size", { option: 1, text: "is close, but call it size" }],
  ["1: keep it\nand document it", { option: 0, text: "keep it\nand document it" }],
  ["LIMIT", { option: 1, text: "" }],
  ["  limit  \nwith a default of 10", { option: 1, text: "with a default of 10" }],
  ["> 1. max_items\n> 2. limit\n\n2", { option: 1, text: "" }],
])("%j picks an option", (body, answer) => {
  expect(parseAnswer(question, body)).toEqual(answer);
});

test.each(["4", "0", "Use size instead.", "limit it to 10"])("%j is free text", (body) => {
  expect(parseAnswer(question, body)).toEqual({ option: null, text: body });
});

test("a question with no options takes every reply as free text, without its quoted lines", () => {
  expect(parseAnswer({ options: [] }, "> Which name?\n1")).toEqual({ option: null, text: "1" });
});

test("free text is trimmed and clipped to the answer limit; a reply of only quotes is empty", () => {
  expect(parseAnswer(question, `  ${"x".repeat(ANSWER_TEXT_MAX + 10)}`).text.length).toBe(ANSWER_TEXT_MAX);
  expect(parseAnswer(question, "> quoted\n\n")).toEqual({ option: null, text: "" });
});

import { describe, expect, test } from "bun:test";
import { assessmentInputSchema, type MergeAssessment, parseAssessment } from "./assessment";

const assessment = (over: Partial<MergeAssessment> = {}): MergeAssessment => ({
  recommendation: "merge",
  interpretation: "Sort the list by name.",
  assumptions: ["Case-insensitive, like the search box."],
  confidence: { confident: true },
  ...over,
});
const unsure = (reason: string) => assessment({ recommendation: "handover", confidence: { confident: false, reason } });
const ok = (note = "fine") => ({ ok: true, note });
/** The six-check shape agents reported before confidence replaced it. */
const legacy = (over: Record<string, unknown> = {}) => ({
  recommendation: "merge",
  interpretation: "Sort the list by name.",
  assumptions: ["Case-insensitive, like the search box."],
  checks: { interpretation: ok(), proven: ok(), contained: ok(), reversible: ok(), noTasteCalls: ok(), noSurprises: ok() },
  ...over,
});
const valid = (input: unknown) => assessmentInputSchema.safeParse(input).success;

describe("assessmentInputSchema", () => {
  test.each([
    ["a confident merge", assessment()],
    ["a handover that says why", unsure("I guessed the empty state from the issue's screenshot.")],
    ["free-text notes", assessment({ notes: "Adds the requested exports to index.ts." })],
    ["the six-check shape", legacy()],
    ["a six-check merge with a failed check", legacy({ checks: { ...legacy().checks, contained: { ok: false, note: "It expands the public API." } } })],
    ["a six-check handover", legacy({ recommendation: "handover", checks: { ...legacy().checks, noTasteCalls: { ok: false, note: "Copy" } }, reviewFocus: "The copy" })],
  ])("accepts %s", (_, input) => {
    expect(valid(input)).toBe(true);
  });

  test.each([
    ["an unknown recommendation", { ...assessment(), recommendation: "ship" }],
    ["not confident without a reason", assessment({ recommendation: "handover", confidence: { confident: false } })],
    ["a handover while confident", assessment({ recommendation: "handover" })],
    ["a merge while not confident", assessment({ confidence: { confident: false, reason: "Unsure" } })],
    ["no confidence", { ...assessment(), confidence: undefined }],
    ["an interpretation over the size limit", assessment({ interpretation: "x".repeat(2001) })],
    ["too many assumptions", assessment({ assumptions: Array.from({ length: 13 }, () => "a") })],
    ["a six-check report missing a check", legacy({ checks: { ...legacy().checks, noSurprises: undefined } })],
    ["a six-check report with an empty note", legacy({ checks: { ...legacy().checks, contained: { ok: true, note: "" } } })],
  ])("refuses %s", (_, input) => {
    expect(valid(input)).toBe(false);
  });
});

describe("parseAssessment", () => {
  test("the current shape reads as is, and anything else is no assessment", () => {
    expect(parseAssessment(assessment())).toEqual(assessment());
    expect(parseAssessment({ recommendation: "merge" })).toBeNull();
  });

  test("a six-check merge reads as confident", () => {
    expect(parseAssessment(legacy({ reviewFocus: "The sort" }))).toEqual({ ...assessment(), notes: "The sort" });
  });

  test("a six-check handover reads as not confident, its failed checks the reason", () => {
    expect(parseAssessment(legacy({ recommendation: "handover", checks: { ...legacy().checks, proven: { ok: false, note: "No test." } }, reviewFocus: "The sort" }))).toEqual({
      ...unsure("Proven: No test."),
      notes: "The sort",
    });
  });

  test("with every check ok, a six-check handover's review focus is the reason", () => {
    expect(parseAssessment(legacy({ recommendation: "handover", reviewFocus: "The sort" }))).toEqual(unsure("The sort"));
  });

  test("six long failed-check notes still read back as a reason within its limit", () => {
    const long = Object.fromEntries(Object.keys(legacy().checks).map((c) => [c, { ok: false, note: "x".repeat(500) }]));
    expect(parseAssessment(legacy({ recommendation: "handover", checks: long }))?.confidence.reason?.length).toBeLessThanOrEqual(1000);
  });
});

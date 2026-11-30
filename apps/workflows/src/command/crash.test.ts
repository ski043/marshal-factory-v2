import { describe, expect, test } from "bun:test";
import { parseCommandKill } from "./crash";

describe("parseCommandKill", () => {
  test("accepts before-exec, after-exit and after-output-commit with a chunk count", () => {
    expect(parseCommandKill("before-exec")).toEqual({ point: "before-exec", chunks: null });
    expect(parseCommandKill("after-exit")).toEqual({ point: "after-exit", chunks: null });
    expect(parseCommandKill("after-output-commit@seq3")).toEqual({ point: "after-output-commit", chunks: 3 });
  });

  test.each(["after-output-commit", "after-output-commit@seq0", "before-exec@seq2", "after-upload", "ingest-after-commit@seq3"])("refuses %p", (spec) => {
    expect(() => parseCommandKill(spec)).toThrow(/must be before-exec, after-exit or after-output-commit@seq<N>/);
  });
});

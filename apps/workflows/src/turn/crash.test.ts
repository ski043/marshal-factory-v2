import { describe, expect, test } from "bun:test";
import { parseSelfKill } from "./crash";

describe("parseSelfKill", () => {
  test.each(["ingest-before-commit@seq5", "ingest-after-commit", "after-input", "after-prepare", "after-finished-ingested", "after-pr-start", "after-reserve@seq3", "nowhere"])(
    "refuses %p, which a retry would reach again or which names no point",
    (spec) => {
      expect(() => parseSelfKill(spec)).toThrow(/must be ingest-after-commit@seq<N>/);
    },
  );

  test("accepts the seq-bound ingest point and the points a run reaches once", () => {
    expect(parseSelfKill("ingest-after-commit@seq20")).toEqual({ point: "ingest-after-commit", seq: 20 });
    expect(parseSelfKill("after-turn-started")).toEqual({ point: "after-turn-started", seq: null });
  });
});

import { describe, expect, test } from "bun:test";
import { formatCursor, isAfter, JOB_START, parseCursor } from "./cursor";

describe("job cursors", () => {
  test("round-trip through the wire form", () => {
    expect(parseCursor(formatCursor({ tx: "9007199254740993", seq: 42 }))).toEqual({ tx: "9007199254740993", seq: 42 });
    expect(parseCursor("0-0")).toEqual(JOB_START);
  });

  test.each(["", "12", "12-", "-3", "a-1", "1-2-3", "123456789012345678901-1", " 1-2"])("refuse %p", (wire) => {
    expect(parseCursor(wire)).toBeNull();
  });

  test("order by transaction as an integer, then by seq", () => {
    expect(isAfter({ tx: "10", seq: 1 }, { tx: "9", seq: 500 })).toBe(true);
    expect(isAfter({ tx: "9007199254740993", seq: 1 }, { tx: "9007199254740992", seq: 9 })).toBe(true);
    expect(isAfter({ tx: "7", seq: 3 }, { tx: "7", seq: 3 })).toBe(false);
    expect(isAfter({ tx: "7", seq: 2 }, { tx: "7", seq: 3 })).toBe(false);
  });
});

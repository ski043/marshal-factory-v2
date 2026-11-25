import { describe, expect, test } from "bun:test";
import { bundlePaths, FOLLOW_EXIT, rootOfBundle } from "./protocol";

describe("protocol", () => {
  test("follow's exit codes never collide with a shell's own (1, 2, 126, 127, 137) or with each other", () => {
    const codes = Object.values(FOLLOW_EXIT);
    for (const shell of [1, 2, 126, 127, 137]) expect(codes).not.toContain(shell as never);
    expect(new Set(codes).size).toBe(codes.length);
  });

  test("the driver finds the root the host installed it under", () => {
    expect(rootOfBundle(bundlePaths("/opt/factory", "abc123def456").driver)).toBe("/opt/factory");
  });
});

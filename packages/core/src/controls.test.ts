import { describe, expect, test } from "bun:test";
import { CONTROL_KINDS, ControlId, controlIdOf, controlKindOf } from "./controls";

const at = new Date("2026-11-27T10:00:00.123Z");

describe("control ids", () => {
  test.each(CONTROL_KINDS)("a %s id parses, sorts by time, and reads back as its kind", (kind) => {
    const id = controlIdOf(kind, at, "3f1c2a8e-0000-4000-8000-000000000001");
    expect(ControlId.safeParse(id).success).toBe(true);
    expect(id.startsWith(`${at.getTime()}-${kind}-`)).toBe(true);
    expect(controlKindOf(id)).toBe(kind);
    expect(controlIdOf(kind, new Date(at.getTime() + 1), "r") > id).toBe(true);
  });

  test("the same request names the same file; another request names another", () => {
    expect(controlIdOf("steer", at, "a")).toBe(controlIdOf("steer", at, "a"));
    expect(controlIdOf("steer", at, "a")).not.toBe(controlIdOf("steer", at, "b"));
  });

  test("deadline stays the deadline; Phase 1 and unknown ids read as stop", () => {
    expect(controlKindOf("deadline")).toBe("deadline");
    expect(controlKindOf("ops-stop-1764237600000")).toBe("stop");
    expect(controlKindOf("1764237600000-nudge-aaaaaaaa")).toBe("stop");
  });
});

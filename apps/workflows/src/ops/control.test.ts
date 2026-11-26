import { ControlId, controlKindOf, TurnId } from "@factory/core";
import { describe, expect, test } from "bun:test";
import { ControlInput, controlFileId } from "./control";

const turn = TurnId.parse("turn_ops_1");
const first = new Date("2026-11-27T10:00:00Z");
const retry = new Date("2026-11-27T10:02:30Z");

describe("controlTurn control files", () => {
  test.each(["steer", "interrupt"] as const)("a retried %s run reuses the file its first attempt wrote, so the driver reads it once", (kind) => {
    const key = `${turn}:trn-abc`;
    const id = controlFileId(kind, key, [], first);
    expect(ControlId.safeParse(id).success).toBe(true);
    expect(controlKindOf(id)).toBe(kind);
    expect(controlFileId(kind, key, ["1764237000000-stop-aaaaaaaa.json", `${id}.json`, `${id}.json.k3j2`], retry)).toBe(id);
  });

  test("another run, another kind, or a draft that never landed gets a fresh file", () => {
    const id = controlFileId("steer", `${turn}:trn-abc`, [], first);
    expect(controlFileId("steer", `${turn}:trn-def`, [`${id}.json`], retry)).not.toBe(id);
    expect(controlFileId("interrupt", `${turn}:trn-abc`, [`${id}.json`], retry)).not.toBe(id);
    expect(controlFileId("steer", `${turn}:trn-abc`, [`${id}.json.k3j2`], retry)).not.toBe(id);
  });

  test("steer takes a message and an optional requestId; interrupt takes no message", () => {
    expect(ControlInput.parse({ turn, action: "steer", message: "go", requestId: "r1" })).toMatchObject({ action: "steer", requestId: "r1", waitMs: 300_000 });
    expect(() => ControlInput.parse({ turn, action: "steer" })).toThrow();
    expect(() => ControlInput.parse({ turn, action: "interrupt", message: "go" })).toThrow();
  });
});

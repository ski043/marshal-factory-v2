import { ControlId, controlKindOf, TurnId } from "@factory/core";
import { describe, expect, test } from "bun:test";
import { controlRequest, opsControlId } from "./control";

const turn = TurnId.parse("turn_ops_1");
const ctx = (taskRunId?: string) => ({ metadata: taskRunId === undefined ? {} : { taskRunId } });

describe("controlTurn control files", () => {
  test("every attempt of one Render run keys the control by the task run id; a requestId overrides it", () => {
    expect(controlRequest(ctx("trn-abc"), { turn, action: "steer", message: "go" }).key).toBe(`${turn}:trn-abc`);
    expect(controlRequest(ctx("trn-abc"), { turn, action: "interrupt", requestId: "r1" }).key).toBe(`${turn}:r1`);
    expect(controlRequest(ctx(), { turn, action: "interrupt" }).key).not.toBe(controlRequest(ctx(), { turn, action: "interrupt" }).key);
  });

  test.each(["steer", "interrupt"] as const)("a retried %s run names the identical file, whatever the clock", (kind) => {
    const { key } = controlRequest(ctx("trn-abc"), { turn, action: kind, ...(kind === "steer" ? { message: "go" } : {}) });
    const id = opsControlId(kind, key);
    expect(ControlId.safeParse(id).success).toBe(true);
    expect(controlKindOf(id)).toBe(kind);
    expect(opsControlId(kind, key)).toBe(id);
    expect(opsControlId(kind, `${turn}:trn-def`)).not.toBe(id);
  });

  test("steer takes a message; interrupt takes none", () => {
    expect(() => controlRequest(ctx("trn-abc"), { turn, action: "steer" })).toThrow();
    expect(() => controlRequest(ctx("trn-abc"), { turn, action: "interrupt", message: "go" })).toThrow();
  });
});

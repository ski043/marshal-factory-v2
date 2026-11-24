import { describe, expect, test } from "bun:test";
import { canTurnTransition, isTerminalTurn, TURN_STATES, type TurnState } from "./turns";

const allowed: [TurnState, TurnState][] = [
  ["pending", "running"],
  ["pending", "cancelled"],
  ["pending", "failed"],
  ["running", "done"],
  ["running", "cancelled"],
  ["running", "failed"],
];

describe("turn states", () => {
  test("exactly these moves are allowed", () => {
    const every = TURN_STATES.flatMap((from) => TURN_STATES.map((to): [TurnState, TurnState] => [from, to]));
    expect(every.filter(([from, to]) => canTurnTransition(from, to))).toEqual(allowed);
  });

  test.each(["done", "cancelled", "failed"] as const)("%s is terminal and has no exits", (state) => {
    expect(isTerminalTurn(state)).toBe(true);
    expect(TURN_STATES.filter((to) => canTurnTransition(state, to))).toEqual([]);
  });

  test("pending and running are not terminal", () => {
    expect(isTerminalTurn("pending")).toBe(false);
    expect(isTerminalTurn("running")).toBe(false);
  });

  test("a turn never goes back to pending or reruns", () => {
    expect(TURN_STATES.filter((from) => canTurnTransition(from, "pending"))).toEqual([]);
    expect(canTurnTransition("running", "running")).toBe(false);
  });
});

import { describe, expect, test } from "bun:test";
import { canTurnTransition, isTerminalTurn, OUTCOMES, outcomeOf, StopReason, TURN_STATES, TurnOutcome, turnCost, type TurnState } from "./turns";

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

describe("turn outcomes", () => {
  test("outcomeOf is total over StopReason and every outcome lands in a state reachable from running", () => {
    for (const stop of StopReason.options) {
      const outcome = outcomeOf({ stop, stoppedBy: null });
      expect(canTurnTransition("running", OUTCOMES[outcome].state)).toBe(true);
    }
    for (const outcome of TurnOutcome.options) expect(canTurnTransition("running", OUTCOMES[outcome].state)).toBe(true);
  });

  test("a stop by the deadline control fails the job; any other stop only cancels the turn", () => {
    expect(outcomeOf({ stop: "stopped", stoppedBy: "deadline" })).toBe("stopped_deadline");
    expect(OUTCOMES.stopped_deadline.failsJobWith).toBe("turn_failed");
    expect(OUTCOMES.cancelled.failsJobWith).toBe("stop");
    expect(outcomeOf({ stop: "stopped", stoppedBy: "job_stopped" })).toBe("cancelled");
    expect(outcomeOf({ stop: "end_turn", stoppedBy: null })).toBe("done");
    expect(outcomeOf({ stop: "agent_exited", stoppedBy: null })).toBe("failed_agent");
  });
});

describe("turnCost", () => {
  test.each([
    [null, 0.0012, 0.0012],
    [0.000918, 0.001216, 0.000298],
    [0.002, 0.001, 0.001],
    [0.001, null, null],
    [null, null, null],
  ])("prior %p, final %p costs %p", (prior, final, expected) => {
    expect(turnCost(prior, final)).toBe(expected);
  });
});

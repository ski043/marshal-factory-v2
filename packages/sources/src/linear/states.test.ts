import { describe, expect, test } from "bun:test";
import { type LinearState, pickState } from "./states";

const state = (name: string, type: string, position: number): LinearState => ({ id: name, name, type, position });
const DEFAULT = [state("Backlog", "backlog", 0), state("Todo", "unstarted", 1), state("In Progress", "started", 2), state("In Review", "started", 3), state("Done", "completed", 4), state("Canceled", "canceled", 5)];
const RENAMED = [state("Ready", "unstarted", 1), state("Queued", "unstarted", 0), state("Doing", "started", 2), state("Shipped", "completed", 3)];

describe("pickState", () => {
  test("a default team gets the states by name", () => {
    expect(pickState(DEFAULT, "in_progress")?.name).toBe("In Progress");
    expect(pickState(DEFAULT, "in_review")?.name).toBe("In Review");
    expect(pickState(DEFAULT, "todo")?.name).toBe("Todo");
    expect(pickState(DEFAULT, "done")?.name).toBe("Done");
  });

  test("a team that renamed its states gets the first state of the type", () => {
    expect(pickState(RENAMED, "in_progress")?.name).toBe("Doing");
    expect(pickState(RENAMED, "todo")?.name).toBe("Queued");
    expect(pickState(RENAMED, "done")?.name).toBe("Shipped");
  });

  test("a team with no review state leaves the issue where it is", () => {
    expect(pickState(RENAMED, "in_review")).toBeNull();
  });
});

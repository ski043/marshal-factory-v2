import { describe, expect, test } from "bun:test";
import { CommandId, type CommandFact, commandsOf, type EndedCommand, NO_COMMANDS } from "./commands";
import { TurnId } from "./ids";

const T1 = TurnId.parse("turn_1");
const T2 = TurnId.parse("turn_2");
const C1 = CommandId.parse(`cmd_${"a".repeat(24)}`);
const C2 = CommandId.parse(`cmd_${"b".repeat(24)}`);

const requested = (id: CommandId, text = "npm test"): CommandFact => ({ kind: "command_requested", id, text, by: "user:owner" });
const ended = (id: CommandId, exitCode: number | null = 0): CommandFact => ({ kind: "command_ended", id, outcome: exitCode === 0 ? "ok" : "exit_nonzero", exitCode });
const C1_ENDED: EndedCommand = { id: C1, text: "npm test", by: "user:owner", outcome: "ok", exitCode: 0 };

describe("the command fold over an attempt stream", () => {
  test("an attempt with no command has nothing open, nothing since the turn and nothing unpushed", () => {
    expect(commandsOf([{ kind: "turn_requested", turn: T1 }, { kind: "pr_settled", turn: T1, failure: null }])).toEqual(NO_COMMANDS);
  });

  test("a requested command with no end is open, and is not yet counted as ended", () => {
    expect(commandsOf([{ kind: "turn_requested", turn: T1 }, requested(C1)])).toEqual({ open: true, sinceTurn: [], unpushed: [] });
  });

  test("commands that ended after the latest turn request are since the turn, with their text, author and exit code", () => {
    const view = commandsOf([{ kind: "turn_requested", turn: T1 }, { kind: "pr_settled", turn: T1, failure: null }, requested(C1, "git status"), ended(C1), requested(C2, "npm test"), ended(C2, 1)]);
    expect(view.open).toBe(false);
    const both: EndedCommand[] = [
      { id: C1, text: "git status", by: "user:owner", outcome: "ok", exitCode: 0 },
      { id: C2, text: "npm test", by: "user:owner", outcome: "exit_nonzero", exitCode: 1 },
    ];
    expect(view.sinceTurn).toEqual(both);
    expect(view.unpushed).toEqual(both);
  });

  test("a turn requested after a command clears sinceTurn at once, and unpushed only once that turn's PR settles", () => {
    const base: CommandFact[] = [{ kind: "turn_requested", turn: T1 }, { kind: "pr_settled", turn: T1, failure: null }, requested(C1), ended(C1), { kind: "turn_requested", turn: T2 }];
    expect(commandsOf(base), "the turn is requested but has not pushed").toEqual({ open: false, sinceTurn: [], unpushed: [C1_ENDED] });
    expect(commandsOf([...base, { kind: "pr_settled", turn: T2, failure: null }])).toEqual({ open: false, sinceTurn: [], unpushed: [] });
  });

  test("a later turn's PR pushes the commands when it opens or finds no change, and not when it fails any other way", () => {
    const base: CommandFact[] = [{ kind: "turn_requested", turn: T1 }, requested(C1), ended(C1), { kind: "turn_requested", turn: T2 }];
    const settled = (failure: string | null): CommandFact[] => [...base, { kind: "pr_settled", turn: T2, failure }];
    expect(commandsOf(settled(null)).unpushed, "pr.opened").toEqual([]);
    expect(commandsOf(settled("no_changes")).unpushed, "a settled empty diff").toEqual([]);
    for (const failure of ["open_failed", "secret_in_changes", "truncated", "not_installed"]) expect(commandsOf(settled(failure)).unpushed, failure).toEqual([C1_ENDED]);
  });

  test("an earlier turn's PR settling after the command does not push it", () => {
    const facts: CommandFact[] = [{ kind: "turn_requested", turn: T1 }, requested(C1), ended(C1), { kind: "pr_settled", turn: T1, failure: null }];
    expect(commandsOf(facts).unpushed).toEqual([C1_ENDED]);
  });
});

import { describe, expect, test } from "bun:test";
import { COMMAND_LIMITS, CommandId, type CommandFact, commandOutcomeOf, commandsOf, type EndedCommand, NO_COMMANDS } from "./commands";
import { TurnId } from "./ids";

const T1 = TurnId.parse("turn_1");
const T2 = TurnId.parse("turn_2");
const C1 = CommandId.parse(`cmd_${"a".repeat(24)}`);
const C2 = CommandId.parse(`cmd_${"b".repeat(24)}`);

const requested = (id: CommandId, text = "npm test"): CommandFact => ({ kind: "command_requested", id, text, by: "user:owner" });
const ended = (id: CommandId, exitCode: number | null = 0): CommandFact => ({ kind: "command_ended", id, outcome: exitCode === 0 ? "ok" : "exit_nonzero", exitCode });
const C1_ENDED: EndedCommand = { id: C1, text: "npm test", by: "user:owner", outcome: "ok", exitCode: 0 };

describe("the command fold over an attempt stream", () => {
  test("an attempt with no command has nothing open and nothing unpushed", () => {
    expect(commandsOf([{ kind: "turn_requested", turn: T1 }, { kind: "pr_settled", turn: T1, failure: null }])).toEqual(NO_COMMANDS);
  });

  test("a requested command is open with no run, is running once its run is recorded, and is not yet counted as ended", () => {
    const asked: CommandFact[] = [{ kind: "turn_requested", turn: T1 }, requested(C1)];
    expect(commandsOf(asked)).toEqual({ open: { id: C1, text: "npm test", by: "user:owner", runId: null }, unpushed: [] });
    expect(commandsOf([...asked, { kind: "command_started", id: C1, runId: "trn-1" }]).open).toEqual({ id: C1, text: "npm test", by: "user:owner", runId: "trn-1" });
    expect(commandsOf([...asked, { kind: "command_started", id: C1, runId: "trn-1" }, ended(C1)]).open, "an ended command is not open").toBeNull();
  });

  test("a start for a command that was never requested opens nothing", () => {
    expect(commandsOf([{ kind: "command_started", id: C1, runId: "trn-1" }]).open).toBeNull();
  });

  test("commandOutcomeOf counts 124 and 137 as a timeout only at the wall", () => {
    expect(commandOutcomeOf(0, 10)).toBe("ok");
    expect(commandOutcomeOf(1, 10)).toBe("exit_nonzero");
    expect(commandOutcomeOf(124, 500), "a command that exits 124 on its own is a failure").toBe("exit_nonzero");
    expect(commandOutcomeOf(124, COMMAND_LIMITS.wallMs)).toBe("timeout");
    expect(commandOutcomeOf(137, COMMAND_LIMITS.wallMs + 5_000), "killed after the grace").toBe("timeout");
  });

  test("commands that ended after the latest turn's push are unpushed, with their text, author and exit code", () => {
    const view = commandsOf([{ kind: "turn_requested", turn: T1 }, { kind: "pr_settled", turn: T1, failure: null }, requested(C1, "git status"), ended(C1), requested(C2, "npm test"), ended(C2, 1)]);
    expect(view.open).toBeNull();
    const both: EndedCommand[] = [
      { id: C1, text: "git status", by: "user:owner", outcome: "ok", exitCode: 0 },
      { id: C2, text: "npm test", by: "user:owner", outcome: "exit_nonzero", exitCode: 1 },
    ];
    expect(view.unpushed).toEqual(both);
  });

  test("a turn requested after a command does not push it; its PR settling does", () => {
    const base: CommandFact[] = [{ kind: "turn_requested", turn: T1 }, { kind: "pr_settled", turn: T1, failure: null }, requested(C1), ended(C1), { kind: "turn_requested", turn: T2 }];
    expect(commandsOf(base), "the turn is requested but has not pushed").toEqual({ open: null, unpushed: [C1_ENDED] });
    expect(commandsOf([...base, { kind: "pr_settled", turn: T2, failure: null }])).toEqual({ open: null, unpushed: [] });
  });

  test("a later turn's PR pushes the commands when it opens or finds no change, and not when it fails any other way", () => {
    const base: CommandFact[] = [{ kind: "turn_requested", turn: T1 }, requested(C1), ended(C1), { kind: "turn_requested", turn: T2 }];
    const settled = (failure: string | null): CommandFact[] => [...base, { kind: "pr_settled", turn: T2, failure }];
    expect(commandsOf(settled(null)).unpushed, "pr.opened").toEqual([]);
    expect(commandsOf(settled("no_changes")).unpushed, "a settled empty diff").toEqual([]);
    for (const failure of ["open_failed", "secret_in_changes", "truncated", "not_installed"]) expect(commandsOf(settled(failure)).unpushed, failure).toEqual([C1_ENDED]);
  });

  test("a refused command never ran, so it is not an unpushed edit", () => {
    const facts: CommandFact[] = [{ kind: "turn_requested", turn: T1 }, requested(C1), { kind: "command_ended", id: C1, outcome: "refused", exitCode: null }];
    expect(commandsOf(facts)).toEqual(NO_COMMANDS);
  });

  test("an earlier turn's PR settling after the command does not push it", () => {
    const facts: CommandFact[] = [{ kind: "turn_requested", turn: T1 }, requested(C1), ended(C1), { kind: "pr_settled", turn: T1, failure: null }];
    expect(commandsOf(facts).unpushed).toEqual([C1_ENDED]);
  });
});

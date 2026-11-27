import { describe, expect, test } from "bun:test";
import type { ChecksAtHead, Readable } from "./pr-view";
import { comparedCommitOf, decideWatch, type MainObservation, mainObservationOf, WATCH } from "./watch";

const mergedAt = new Date("2026-11-27T10:00:00Z");
const merge = { at: mergedAt };
const minutes = (n: number) => new Date(mergedAt.getTime() + n * 60_000);
const MERGE = "a".repeat(40);
const OLD_MAIN = "b".repeat(40);

const read = (value: ChecksAtHead): Readable<ChecksAtHead> => ({ kind: "read", value });
const failing = (...names: string[]) => read({ kind: "failure", failed: names.map((name, i) => ({ name, runId: i + 1 })) });
const at = (sha: string, checks: Readable<ChecksAtHead>, pending: string[] = []): MainObservation => ({ sha, checks, pending, at: minutes(5) });

describe("decideWatch", () => {
  test("the verdict table, with red_preexisting compared at parents[0] for squash and at main_before for rebase", () => {
    expect(comparedCommitOf({ method: "squash", mainBefore: null })).toEqual({ kind: "parent" });
    expect(comparedCommitOf({ method: "merge", mainBefore: OLD_MAIN })).toEqual({ kind: "parent" });
    expect(comparedCommitOf({ method: "rebase", mainBefore: OLD_MAIN }), "a rebase's first parent is the previous rebased commit").toEqual({ kind: "sha", sha: OLD_MAIN });
    expect(comparedCommitOf({ method: "rebase", mainBefore: null })).toBeNull();

    const green = at(MERGE, read({ kind: "success", names: ["test", "main-only"] }));
    expect(decideWatch(merge, green, null, minutes(5))).toEqual({ kind: "end", state: "green", detail: `Main is green at ${MERGE.slice(0, 7)}: test, main-only.` });

    const unfinished: ChecksAtHead[] = [{ kind: "pending", names: ["test"] }, { kind: "none" }];
    for (const value of unfinished) {
      expect(decideWatch(merge, at(MERGE, read(value)), null, minutes(5)), `${value.kind} before the window ends`).toEqual({ kind: "wait", until: minutes(6) });
      expect(decideWatch(merge, at(MERGE, read(value)), null, minutes(59.5)), "the last wait stops at the window's end").toEqual({ kind: "wait", until: minutes(WATCH.windowMs / 60_000) });
      expect(decideWatch(merge, at(MERGE, read(value)), null, minutes(60)), `${value.kind} at the window's end never reverts`).toMatchObject({ kind: "end", state: "expired" });
    }

    const red = at(MERGE, failing("main-only", "test"));
    expect(decideWatch(merge, red, at(OLD_MAIN, read({ kind: "success", names: ["test"] })), minutes(5)), "green before the merge").toEqual({ kind: "revert", failed: ["main-only", "test"] });
    expect(decideWatch(merge, red, at(OLD_MAIN, failing("test")), minutes(5)), "only the names that did not fail before count").toEqual({ kind: "revert", failed: ["main-only"] });
    expect(decideWatch(merge, red, at(OLD_MAIN, failing("test", "main-only", "lint")), minutes(5))).toEqual({
      kind: "end",
      state: "red_preexisting",
      detail: `main-only, test already failed at ${OLD_MAIN.slice(0, 7)}, before this merge.`,
    });
    expect(decideWatch(merge, red, null, minutes(5)), "a red main is never judged without the compared commit").toEqual({ kind: "wait", until: minutes(6) });
    const late = { ...red, at: minutes(60) };
    expect(decideWatch(merge, late, at(OLD_MAIN, read({ kind: "success", names: ["test"] })), minutes(60)), "a red read after the window reverts nothing").toMatchObject({ kind: "end", state: "expired" });

    const unreadable = at(MERGE, { kind: "missing_permission", grant: "checksRead", needs: ["checks"], detail: "422" });
    expect(decideWatch(merge, unreadable, null, minutes(5))).toEqual({ kind: "end", state: "expired", detail: "The App needs Checks read, so the factory cannot judge main and never reverts on a guess." });
  });

  test("a compared commit whose checks are still running, not yet reported or unreadable is no evidence, so the watch waits and never reverts on it", () => {
    const red = at(MERGE, failing("ci"));
    const unsettled = {
      "still running": at(OLD_MAIN, read({ kind: "pending", names: ["ci"] }), ["ci"]),
      "another name failed, ci still running": at(OLD_MAIN, failing("lint"), ["ci"]),
      "nothing reported within the grace": at(OLD_MAIN, read({ kind: "pending", names: [] })),
      unreadable: at(OLD_MAIN, { kind: "missing_permission", grant: "checksRead", needs: ["checks"], detail: "422" }),
    };
    for (const [label, compared] of Object.entries(unsettled)) {
      expect(decideWatch(merge, red, compared, minutes(5)), label).toEqual({ kind: "wait", until: minutes(6) });
      expect(decideWatch(merge, { ...red, at: minutes(59) }, compared, minutes(60)), `${label}, at the window's end`).toMatchObject({ kind: "end", state: "expired" });
    }
    expect(decideWatch(merge, red, at(OLD_MAIN, read({ kind: "none" })), minutes(10)), "no CI at the commit before, past the grace, is a verdict").toEqual({ kind: "revert", failed: ["ci"] });
    expect(decideWatch(merge, red, at(OLD_MAIN, failing("lint"), ["docs"]), minutes(5)), "a name running there that main does not fail is no doubt").toEqual({ kind: "revert", failed: ["ci"] });
    const greenCi = (pending: string[]) => at(OLD_MAIN, read({ kind: "pending", names: pending }), pending);
    expect(decideWatch(merge, red, greenCi(["deploy"]), minutes(5)), "ci green before, a deploy awaiting approval").toEqual({ kind: "revert", failed: ["ci"] });
    expect(decideWatch(merge, red, greenCi(["vercel"]), minutes(5)), "ci green before, an external status left pending").toEqual({ kind: "revert", failed: ["ci"] });
  });

  test("a cancelled run on main is no verdict: it is left out, and its name waits for a completed run", () => {
    const run = (name: string, status: string, conclusion: string | null, id: number) => ({ id, name, status, conclusion });
    const statuses = { totalCount: 0, statuses: [] };
    const cancelled = mainObservationOf(MERGE, { kind: "read", value: { runs: [run("ci", "completed", "cancelled", 1)], statuses } }, mergedAt, minutes(2));
    expect(cancelled.checks, "within the grace, nothing else reported").toEqual(read({ kind: "pending", names: [] }));
    expect(decideWatch(merge, cancelled, null, minutes(2))).toEqual({ kind: "wait", until: minutes(3) });
    const rerun = mainObservationOf(MERGE, { kind: "read", value: { runs: [run("ci", "completed", "cancelled", 1), run("ci", "in_progress", null, 2)], statuses } }, mergedAt, minutes(2));
    expect([rerun.checks, rerun.pending]).toEqual([read({ kind: "pending", names: ["ci"] }), ["ci"]]);
    expect(cancelled.pending, "a name with only a cancelled run has no verdict yet").toEqual(["ci"]);

    const cancelledBefore = mainObservationOf(OLD_MAIN, { kind: "read", value: { runs: [run("ci", "completed", "cancelled", 5), run("deploy", "waiting", null, 6)], statuses } }, mergedAt, minutes(2));
    expect(decideWatch(merge, at(MERGE, failing("ci")), cancelledBefore, minutes(2)), "ci cancelled at the commit before is no evidence it passed there").toEqual({ kind: "wait", until: minutes(3) });

    const before = mainObservationOf(OLD_MAIN, { kind: "read", value: { runs: [run("ci", "completed", "success", 3), run("deploy", "waiting", null, 4)], statuses: { totalCount: 1, statuses: [{ context: "vercel", state: "pending" }] } } }, mergedAt, minutes(2));
    expect(decideWatch(merge, at(MERGE, failing("ci")), before, minutes(2)), "ci passed before; a deploy awaiting approval and a pending status decide nothing").toEqual({ kind: "revert", failed: ["ci"] });
  });
});

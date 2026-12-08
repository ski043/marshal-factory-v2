import { describe, expect, test } from "bun:test";
import type { MergeAssessment } from "./assessment";
import { BUGBOT_ABSENT, BUGBOT_RUNNING, BUGBOT_STARTING, DEFAULT_NO_CI_GRACE_MS, decideMerge, factBlockers, FOREIGN_HEAD, mergeGate, type MergeInput, NO_CI, policyReasons } from "./merge-decision";

const HEAD = "a".repeat(40);
const confident: MergeAssessment = { recommendation: "merge", interpretation: "Create hello.txt.", assumptions: [], confidence: { confident: true } };
const success: MergeInput["pr"]["checks"] = { kind: "read", value: { kind: "success", names: ["test"] } };

const input = (over: Partial<MergeInput> = {}, pr: Partial<MergeInput["pr"]> = {}): MergeInput => ({
  pr: { headSha: HEAD, draft: false, mergeable: "mergeable", checks: success, bugbot: { state: "absent" }, baseRef: "main", author: "marshal-factory[bot]", reviews: [], files: [{ path: "hello.txt", additions: 1, deletions: 0 }], filesTruncated: false, ...pr },
  headOwned: true,
  assessment: confident,
  limits: [],
  refused: null,
  autonomy: "auto",
  requireBugbot: false,
  waitedMs: 60_000,
  ...over,
});

const changesRequested = { id: 9, by: "jan", human: true, state: "changes_requested", at: "2026-11-26T10:00:00.000Z", body: "Rename it." } as const;

describe("the merge decision", () => {
  test("an unowned head, a standing changes_requested review and a pending check are fact blockers, and checks none, a round cap and no assessment are policy reasons only", () => {
    const facts = input({ headOwned: false }, { reviews: [changesRequested], checks: { kind: "read", value: { kind: "pending", names: ["test"] } } });
    expect(factBlockers(facts)).toEqual([FOREIGN_HEAD, "Checks are still running on the latest commit.", "A reviewer requested changes: jan."]);
    expect(policyReasons(facts)).toEqual([]);

    const policy = input({ assessment: null, limits: ["The CI fix loop used all 3 rounds."] }, { checks: { kind: "read", value: { kind: "none" } } });
    expect(factBlockers(policy)).toEqual([]);
    expect(policyReasons(policy)).toEqual([NO_CI, "The agent didn't report an assessment.", "The CI fix loop used all 3 rounds."]);
    expect(decideMerge(policy)).toMatchObject({ outcome: "handover", blockers: [] });
    expect(mergeGate(policy, "owner"), "the owner overrules every policy reason").toEqual([]);
    expect(mergeGate(policy, "auto")).toEqual(expect.arrayContaining([NO_CI, "The CI fix loop used all 3 rounds."]));
  });

  test("a later approval or dismissal clears a reviewer's changes request, and a bot's review never stands", () => {
    const cleared = { ...changesRequested, id: 10, state: "approved" as const, body: "" };
    expect(factBlockers(input({}, { reviews: [changesRequested, cleared] }))).toEqual([]);
    expect(factBlockers(input({}, { reviews: [changesRequested, { ...changesRequested, id: 11, state: "commented" }] })), "a comment does not clear it").toEqual(["A reviewer requested changes: jan."]);
    expect(factBlockers(input({}, { reviews: [{ ...changesRequested, by: "cursor[bot]", human: false }] }))).toEqual([]);
  });

  test("conflicts, failures, a missing grant, another base and trusted edits are fact blockers", () => {
    expect(factBlockers(input({}, { mergeable: "conflicting", checks: { kind: "read", value: { kind: "failure", failed: [{ name: "test", runId: 1 }] } } }))).toEqual([
      "The pull request conflicts with its base branch.",
      "A check failed on the latest commit.",
    ]);
    expect(factBlockers(input({}, { checks: { kind: "missing_permission", grant: "checksRead", needs: ["checks"], detail: "422" } }))).toEqual(["The App needs Checks read."]);
    expect(factBlockers(input({}, { baseRef: "develop" }))).toEqual(["The PR is not the factory's own PR against main."]);
    expect(factBlockers(input({}, { files: [{ path: ".factory/setup.json", additions: 1, deletions: 0 }] }))).toEqual(["The pull request edits what the checks trust: .factory/setup.json."]);
  });

  test("a confident green PR merges at auto and is would_merge at trial, now that a revert is proven", () => {
    expect(decideMerge(input({ autonomy: "auto" }))).toEqual({ outcome: "merge", blockers: [], reasons: [], waitingOn: [] });
    expect(mergeGate(input({ autonomy: "auto" }), "auto")).toEqual([]);
    expect(decideMerge(input({ autonomy: "trial" }))).toEqual({ outcome: "would_merge", blockers: [], reasons: [], waitingOn: [] });
    expect(mergeGate(input({ autonomy: "trial" }), "auto")).toEqual(["The factory may not merge on its own while autonomy is trial."]);
    expect(decideMerge(input({ autonomy: "off" }))).toMatchObject({ outcome: "handover", reasons: ["Autonomy is off, so the factory does not merge on its own."] });
  });

  test("running checks and unknown mergeability are pending until the hour runs out, then a handover", () => {
    const waiting = input({}, { mergeable: "unknown", checks: { kind: "read", value: { kind: "pending", names: [] } } });
    expect(decideMerge(waiting)).toMatchObject({ outcome: "pending", waitingOn: ["GitHub's mergeability check", "checks"] });
    expect(decideMerge({ ...waiting, waitedMs: 61 * 60_000 })).toMatchObject({ outcome: "handover", reasons: ["GitHub's mergeability check, checks didn't finish within 60 minutes."] });
  });
});

describe("a required Bugbot review", () => {
  const bugbot = (state: MergeInput["pr"]["bugbot"], over: Partial<MergeInput> = {}) => input({ requireBugbot: true, waitedMs: 20 * 60_000, ...over }, { bugbot: state });
  const unreviewed: MergeInput["pr"]["bugbot"][] = [{ state: "absent" }, { state: "pending" }, { state: "failed", conclusion: "cancelled" }];

  test("holds back the factory's merge but never the owner's", () => {
    for (const state of unreviewed) {
      const at = bugbot(state);
      expect(decideMerge(at).outcome, state.state).not.toBe("merge");
      expect(decideMerge(at).blockers, state.state).toEqual([]);
      expect(mergeGate(at, "auto").length, state.state).toBeGreaterThan(0);
      expect(mergeGate(at, "owner"), state.state).toEqual([]);
    }
  });

  test("a PR Bugbot never ran on hands over once the grace has passed, not after the hour", () => {
    expect(decideMerge(bugbot({ state: "absent" }, { waitedMs: DEFAULT_NO_CI_GRACE_MS - 1 }))).toEqual({ outcome: "pending", blockers: [], reasons: [BUGBOT_STARTING], waitingOn: ["Bugbot"] });
    expect(decideMerge(bugbot({ state: "absent" }, { waitedMs: DEFAULT_NO_CI_GRACE_MS }))).toEqual({ outcome: "handover", blockers: [], reasons: [BUGBOT_ABSENT], waitingOn: [] });
  });

  test("a running Bugbot keeps the verdict pending for up to the hour, and a finished review merges", () => {
    expect(decideMerge(bugbot({ state: "pending" }))).toEqual({ outcome: "pending", blockers: [], reasons: [BUGBOT_RUNNING], waitingOn: ["Bugbot"] });
    expect(decideMerge(bugbot({ state: "pending" }, { waitedMs: 61 * 60_000 }))).toMatchObject({ outcome: "handover", reasons: ["Bugbot didn't finish within 60 minutes."] });
    expect(decideMerge(bugbot({ state: "reviewed" }))).toEqual({ outcome: "merge", blockers: [], reasons: [], waitingOn: [] });
    expect(mergeGate(bugbot({ state: "reviewed" }), "auto")).toEqual([]);
  });

  test("a failed run hands over, and Bugbot's reason leads the others so the inbox row names it", () => {
    const failed = bugbot({ state: "failed", conclusion: "cancelled" }, { assessment: null });
    expect(decideMerge(failed)).toMatchObject({ outcome: "handover", reasons: ["Bugbot's run ended cancelled, and the repo requires its review.", "The agent didn't report an assessment."] });
    expect(decideMerge(bugbot({ state: "pending" }, { assessment: null })).reasons[0]).toBe(BUGBOT_RUNNING);
  });

  test("off, Bugbot changes no outcome", () => {
    for (const state of [...unreviewed, { state: "reviewed" } as const]) {
      for (const over of [{}, { autonomy: "trial" as const }, { assessment: null }, { waitedMs: 2 * 60 * 60_000 }]) {
        const off = input(over, { bugbot: state });
        const reviewed = input(over, { bugbot: { state: "reviewed" } });
        expect(decideMerge(off), state.state).toEqual(decideMerge(reviewed));
        expect(mergeGate(off, "auto"), state.state).toEqual(mergeGate(reviewed, "auto"));
      }
    }
  });
});

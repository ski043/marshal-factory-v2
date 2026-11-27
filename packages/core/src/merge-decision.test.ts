import { describe, expect, test } from "bun:test";
import type { MergeAssessment } from "./assessment";
import { decideMerge, effectiveAutonomy, factBlockers, FOREIGN_HEAD, MERGE_AUTONOMY_CAP, mergeGate, type MergeInput, NO_CI, policyReasons } from "./merge-decision";

const HEAD = "a".repeat(40);
const confident: MergeAssessment = { recommendation: "merge", interpretation: "Create hello.txt.", assumptions: [], confidence: { confident: true } };
const success: MergeInput["pr"]["checks"] = { kind: "read", value: { kind: "success", names: ["test"] } };

const input = (over: Partial<MergeInput> = {}, pr: Partial<MergeInput["pr"]> = {}): MergeInput => ({
  pr: { headSha: HEAD, draft: false, mergeable: "mergeable", checks: success, baseRef: "main", author: "marshal-factory[bot]", reviews: [], files: [{ path: "hello.txt", additions: 1, deletions: 0 }], filesTruncated: false, ...pr },
  headOwned: true,
  assessment: confident,
  limits: [],
  refused: null,
  autonomy: "auto",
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

  test("autonomy is capped at trial: a confident green PR is would_merge, and only an effective auto merges", () => {
    expect(MERGE_AUTONOMY_CAP).toBe("trial");
    expect(effectiveAutonomy("auto")).toBe("trial");
    expect(effectiveAutonomy("off")).toBe("off");
    expect(decideMerge(input())).toEqual({ outcome: "would_merge", blockers: [], reasons: [], waitingOn: [] });
    expect(mergeGate(input(), "auto")).toEqual(["The factory may not merge on its own while autonomy is trial."]);
    expect(decideMerge(input({ autonomy: "off" }))).toMatchObject({ outcome: "handover", reasons: ["Autonomy is off, so the factory does not merge on its own."] });
  });

  test("running checks and unknown mergeability are pending until the hour runs out, then a handover", () => {
    const waiting = input({}, { mergeable: "unknown", checks: { kind: "read", value: { kind: "pending", names: [] } } });
    expect(decideMerge(waiting)).toMatchObject({ outcome: "pending", waitingOn: ["GitHub's mergeability check", "checks"] });
    expect(decideMerge({ ...waiting, waitedMs: 61 * 60_000 })).toMatchObject({ outcome: "handover", reasons: ["GitHub's mergeability check, checks didn't finish within 60 minutes."] });
  });
});

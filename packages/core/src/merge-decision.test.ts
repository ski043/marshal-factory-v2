import { describe, expect, test } from "bun:test";
import { type MergeAssessment, parseAssessment } from "./assessment";
import type { HeadEvidence } from "./evidence";
import { approvalBlockers, type DecisionInput, decideMerge, DEFAULT_POLICY, noCiReason, type PrFacts, reviewSummary } from "./merge-decision";
import { uiFiles } from "./screenshots";

const assessment = (over: Partial<MergeAssessment> = {}): MergeAssessment => ({
  recommendation: "merge",
  interpretation: "Sort the list by name.",
  assumptions: ["Case-insensitive, like the search box."],
  confidence: { confident: true },
  ...over,
});
const unsure = (reason: string) => assessment({ recommendation: "handover", confidence: { confident: false, reason } });
const ok = (note = "fine") => ({ ok: true, note });
const legacy = (over: Record<string, unknown> = {}) => ({
  recommendation: "merge",
  interpretation: "Sort the list by name.",
  assumptions: ["Case-insensitive, like the search box."],
  checks: { interpretation: ok(), proven: ok(), contained: ok(), reversible: ok(), noTasteCalls: ok(), noSurprises: ok() },
  ...over,
});

const NOW = 1_800_000_000_000;
const facts = (over: Partial<PrFacts> = {}): PrFacts => ({
  headSha: "h1",
  mergeable: "mergeable",
  checks: "success",
  bugbot: { review: { state: "reviewed" }, findings: [] },
  files: [{ path: "src/list.tsx", additions: 10, deletions: 2 }],
  ...over,
});
const input = (over: Partial<DecisionInput> = {}): DecisionInput => ({
  policy: { ...DEFAULT_POLICY, autonomy: "trial" },
  assessment: assessment(),
  labels: ["factory"],
  pr: facts(),
  headSeenAt: NOW - 60_000,
  now: NOW,
  evidence: { state: "verified", sha: "h1", passed: 4, total: 4, producer: "agent" },
  runner: { kind: "unavailable", reason: "the run isn't in a cloud sandbox, so the factory can't run them itself" },
  browser: false,
  trustEdits: [],
  ...over,
});
const handsOver = (over: Partial<DecisionInput>, pattern: RegExp) => {
  const decision = decideMerge(input(over));
  expect(decision.outcome).toBe("handover");
  expect(decision.reasons.some((r) => pattern.test(r)), JSON.stringify(decision.reasons)).toBe(true);
};
const auto = { policy: { ...DEFAULT_POLICY, autonomy: "auto" as const } };
type HandoverCase = [string, Partial<DecisionInput>, RegExp];

describe("policy", () => {
  test("merge when confident is the default", () => {
    expect(DEFAULT_POLICY).toEqual({ autonomy: "auto", requireBugbot: true });
  });

  test("trial and auto merge when everything holds", () => {
    expect(decideMerge(input())).toEqual({ outcome: "merge", reasons: [] });
    expect(decideMerge(input(auto))).toEqual({ outcome: "merge", reasons: [] });
    expect(decideMerge(input({ policy: DEFAULT_POLICY }))).toEqual({ outcome: "merge", reasons: [] });
  });

  test("off evaluates nothing, and anything else needs the PR's facts", () => {
    expect(decideMerge(input({ policy: { ...DEFAULT_POLICY, autonomy: "off" }, pr: null }))).toEqual({ outcome: "handover", reasons: [] });
    expect(() => decideMerge(input({ pr: null }))).toThrow(/needs the PR's facts/);
  });
});

describe("the agent's assessment", () => {
  test("a run with no assessment hands over", () => {
    expect(decideMerge(input({ assessment: null }))).toEqual({ outcome: "handover", reasons: ["The agent didn't report an assessment."] });
  });

  test("the agent hands over only when it isn't confident, and says why", () => {
    expect(decideMerge(input({ assessment: unsure("I assumed the list sorts by display name.") }))).toEqual({
      outcome: "handover",
      reasons: ["The agent isn't confident: I assumed the list sorts by display name."],
    });
    expect(decideMerge(input({ assessment: assessment({ interpretation: "Export the helpers the issue lists.", notes: "Adds three exports." }) }))).toEqual({
      outcome: "merge",
      reasons: [],
    });
  });

  test("an old merge recommendation with a failed check no longer hands over, and an old handover names its failed check", () => {
    expect(decideMerge(input({ assessment: parseAssessment(legacy({ checks: { ...legacy().checks, contained: { ok: false, note: "It expands the public API." } } })) }))).toEqual({
      outcome: "merge",
      reasons: [],
    });
    expect(
      decideMerge(input({ assessment: parseAssessment(legacy({ recommendation: "handover", checks: { ...legacy().checks, proven: { ok: false, note: "No test covers it." } } })) })).reasons,
    ).toEqual(["The agent isn't confident: Proven: No test covers it."]);
  });
});

describe("hard limits", () => {
  test.each<HandoverCase>([
    ["the review label", { labels: ["factory", "Review"] }, /"review" label/],
    ["a failed check", { pr: facts({ checks: "failure" }) }, /check failed/],
    ["a conflict", { pr: facts({ mergeable: "conflicting" }) }, /conflicts/],
    ["an open Bugbot finding", { pr: facts({ bugbot: { review: { state: "reviewed" }, findings: [{ severity: "medium", resolved: false }] } }) }, /1 unresolved medium or high finding/],
    ["a crashed Bugbot", { pr: facts({ bugbot: { review: { state: "failed", conclusion: "timed_out" }, findings: [] } }) }, /^Bugbot didn't complete its review \(timed_out\)\.$/],
  ])("%s hands over", (_, over, pattern) => {
    handsOver(over, pattern);
  });

  test("resolved and low findings pass", () => {
    expect(decideMerge(input({ pr: facts({ bugbot: { review: { state: "reviewed" }, findings: [{ severity: "high", resolved: true }, { severity: "low", resolved: false }] } }) })).outcome).toBe("merge");
  });

  test.each([
    ["a 303-line pull request", [{ path: "a.ts", additions: 200, deletions: 103 }]],
    ["a migration", [{ path: "drizzle/0001.sql", additions: 1, deletions: 0 }]],
    ["a manifest change", [{ path: "package.json", additions: 1, deletions: 1 }]],
  ])("size and paths are no hard limit: %s merges", (_, files) => {
    expect(decideMerge(input({ pr: facts({ files }) }))).toEqual({ outcome: "merge", reasons: [] });
  });
});

describe("waiting", () => {
  test("running checks and Bugbot are pending, not a handover", () => {
    expect(decideMerge(input({ pr: facts({ checks: "pending", bugbot: { review: { state: "pending" }, findings: [] } }) }))).toEqual({
      outcome: "pending",
      reasons: ["Waiting for checks, Bugbot."],
    });
    expect(decideMerge(input({ pr: facts({ mergeable: "unknown" }) })).outcome).toBe("pending");
  });

  test("pending past the timeout hands over, and a hard failure does not wait", () => {
    handsOver({ pr: facts({ checks: "pending" }), headSeenAt: NOW - 61 * 60_000 }, /^Checks didn't finish within 60 minutes\.$/);
    handsOver({ pr: facts({ checks: "pending", mergeable: "conflicting" }) }, /conflicts/);
  });
});

describe("verified at head", () => {
  test.each<HandoverCase>([
    ["no checks", { evidence: { state: "no_checks" } }, /^No checks defined for this repo\.$/],
    ["a failed check at the head", { evidence: { state: "failed", sha: "h1", failed: ["test", "build"], passed: 2, total: 4 } }, /^Checks failed at h1: test, build\.$/],
    ["no evidence and nobody to verify", { evidence: { state: "missing" } }, /^Not verified at h1: no checks were reported for it; the run isn't in a cloud sandbox/],
    ["evidence for an older commit", { evidence: { state: "stale", sha: "h0" } }, /^Not verified at h1: the latest checks ran at h0;/],
    ["a dirty tree", { evidence: { state: "dirty", sha: "h1" } }, /uncommitted changes/],
    ["a required check that didn't run", { evidence: { state: "incomplete", sha: "h1", missing: ["build"] } }, /didn't include build/],
    ["checks that ran other commands", { evidence: { state: "untrusted", sha: "h1", mismatched: ["test"] } }, /^Not verified at h1: the checks ran other commands than the recipe records for test; /],
    ["a PR that edits what its checks run", { trustEdits: ["The pull request edits the recipe the factory trusts: .factory/setup.json."] }, /edits the recipe the factory trusts/],
  ])("%s hands over", (_, over, pattern) => {
    handsOver(over, pattern);
  });

  test("unproven evidence under auto waits for the factory to verify, which may start", () => {
    const unproven: HeadEvidence[] = [
      { state: "untrusted", sha: "h1", mismatched: ["test"] },
      { state: "stale", sha: "h0" },
    ];
    for (const evidence of unproven) {
      expect(decideMerge(input({ ...auto, evidence, runner: { kind: "available" } }))).toEqual({ outcome: "pending", reasons: ["Waiting for verification at h1."], verify: true });
    }
  });

  test("a running verification is waited for, not started again", () => {
    expect(decideMerge(input({ ...auto, evidence: { state: "missing" }, runner: { kind: "running" } }))).toEqual({ outcome: "pending", reasons: ["Waiting for verification at h1."] });
  });

  test("the factory waits until verification is all that is left", () => {
    expect(decideMerge(input({ ...auto, evidence: { state: "missing" }, runner: { kind: "available" }, pr: facts({ checks: "pending" }) }))).toEqual({
      outcome: "pending",
      reasons: ["Waiting for checks, verification at h1."],
    });
  });

  test("the factory doesn't verify a head that may have rigged its checks", () => {
    const decision = decideMerge(input({ ...auto, runner: { kind: "available" }, evidence: { state: "missing" }, trustEdits: ["The pull request edits CI workflows (.github/workflows/ci.yml)."] }));
    expect(decision.verify).toBeUndefined();
  });

  test("a verification that couldn't run, timed out, or failed hands over", () => {
    handsOver({ ...auto, evidence: { state: "untrusted", sha: "h1", mismatched: ["test"] }, runner: { kind: "failed", reason: "its run didn't prove the commit" } }, /the factory couldn't run the checks itself/);
    handsOver({ ...auto, evidence: { state: "missing" }, runner: { kind: "failed", reason: "the job's sandbox is gone" } }, /couldn't run the checks itself: the job's sandbox is gone\.$/);
    handsOver({ ...auto, evidence: { state: "missing" }, runner: { kind: "available" }, headSeenAt: NOW - 61 * 60_000 }, /^Verification at h1 didn't finish within 60 minutes\.$/);
    handsOver({ ...auto, evidence: { state: "failed", sha: "h1", failed: ["lint"], passed: 3, total: 4 }, runner: { kind: "available" } }, /Checks failed at h1: lint/);
  });
});

describe("a repo without CI", () => {
  const noCi = facts({ checks: "none" });

  test("verified evidence at the head merges and says what it relied on", () => {
    expect(noCiReason("h1abcdef99")).toBe("No CI on this repo; relying on the factory's own checks at h1abcde.");
    expect(decideMerge(input({ ...auto, pr: noCi }))).toEqual({ outcome: "merge", reasons: [noCiReason("h1")] });
    expect(decideMerge(input({ pr: noCi })).outcome).toBe("merge");
  });

  test("without passing evidence there is nothing to rely on", () => {
    handsOver({ ...auto, pr: noCi, evidence: { state: "missing" } }, /^Not verified at h1: /);
    handsOver({ ...auto, pr: noCi, evidence: { state: "failed", sha: "h1", failed: ["test"], passed: 3, total: 4 } }, /^Checks failed at h1: test\.$/);
    expect(decideMerge(input({ ...auto, pr: noCi, evidence: { state: "missing" }, runner: { kind: "available" } }))).toEqual({
      outcome: "pending",
      reasons: ["Waiting for verification at h1."],
      verify: true,
    });
  });
});

describe("Require Bugbot review", () => {
  const noBugbot = { policy: { ...DEFAULT_POLICY, autonomy: "auto" as const, requireBugbot: false } };

  test("off: Bugbot is neither awaited nor read", () => {
    expect(decideMerge(input({ ...noBugbot, pr: facts({ checks: "none", bugbot: { review: { state: "pending" }, findings: [] } }) }))).toEqual({ outcome: "merge", reasons: [noCiReason("h1")] });
    expect(decideMerge(input({ ...noBugbot, pr: facts({ bugbot: { review: { state: "pending" }, findings: [] } }), headSeenAt: NOW - 61 * 60_000 })).outcome).toBe("merge");
    expect(decideMerge(input({ ...noBugbot, pr: facts({ bugbot: { review: { state: "failed", conclusion: "timed_out" }, findings: [{ severity: "high", resolved: false }] } }) })).outcome).toBe("merge");
  });

  test("on: Bugbot is waited for until the timeout", () => {
    expect(decideMerge(input({ ...auto, pr: facts({ checks: "none", bugbot: { review: { state: "pending" }, findings: [] } }) }))).toEqual({ outcome: "pending", reasons: ["Waiting for Bugbot."] });
    handsOver({ ...auto, pr: facts({ checks: "none", bugbot: { review: { state: "pending" }, findings: [] } }), headSeenAt: NOW - 61 * 60_000 }, /^Bugbot didn't finish within 60 minutes\.$/);
  });
});

describe("screenshots", () => {
  const withBrowser = (over: Partial<DecisionInput> = {}) => input({ ...auto, browser: true, labels: [], ...over });
  const shots = [{ file: "list.png", caption: "The sorted list." }];

  test("a UI change without screenshots hands over when the agent had a browser", () => {
    expect(decideMerge(withBrowser())).toEqual({ outcome: "handover", reasons: ["The pull request changes UI files (src/list.tsx), but the agent attached no screenshots."] });
    expect(decideMerge(withBrowser({ assessment: assessment({ screenshots: shots }) }))).toEqual({ outcome: "merge", reasons: [] });
    expect(decideMerge(withBrowser({ browser: false }))).toEqual({ outcome: "merge", reasons: [] });
  });

  test("names three UI files and counts the rest; a change no page shows needs none", () => {
    const many = ["a.tsx", "b.css", "c.vue", "d.html", "e.ts"].map((path) => ({ path, additions: 1, deletions: 0 }));
    expect(decideMerge(withBrowser({ pr: facts({ files: many }) })).reasons[0]).toMatch(/\(a\.tsx, b\.css, c\.vue and 1 more\)/);
    expect(decideMerge(withBrowser({ pr: facts({ files: [{ path: "lib/sort.ts", additions: 3, deletions: 1 }] }) }))).toEqual({ outcome: "merge", reasons: [] });
    expect(uiFiles(["app/page.tsx", "styles/site.scss", "README.md", "lib/a.ts"])).toEqual(["app/page.tsx", "styles/site.scss"]);
  });
});

describe("owner approval", () => {
  test("only facts about the PR still block a merge the owner approved", () => {
    expect(approvalBlockers({ checks: "success", mergeable: "mergeable" })).toEqual([]);
    expect(approvalBlockers({ checks: "failure", mergeable: "conflicting" })).toEqual(["A check failed on the latest commit.", "The pull request conflicts with its base branch."]);
    expect(approvalBlockers({ checks: "pending", mergeable: "unknown" })).toHaveLength(2);
    expect(approvalBlockers({ checks: "none", mergeable: "mergeable" })).toEqual([]);
  });

  test("the review summary keeps counts, not patches", () => {
    expect(
      reviewSummary({
        headSha: "h1",
        files: [{ path: "a.ts", additions: 3, deletions: 1 }],
        bugbot: { review: { state: "reviewed" }, findings: [{ severity: "high", resolved: false }, { severity: "low", resolved: false }, { severity: "medium", resolved: true }] },
      }),
    ).toEqual({ headSha: "h1", files: [{ path: "a.ts", additions: 3, deletions: 1 }], fileCount: 1, bugbot: { state: "reviewed", high: 1, medium: 0, low: 1, resolved: 1 } });
  });
});

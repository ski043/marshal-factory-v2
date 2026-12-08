import { describe, expect, test } from "bun:test";
import { DEFAULT_NO_CI_GRACE_MS } from "./merge-decision";
import { bugbotReviewOf, type CheckReport, classifyChecks, clipText, fingerprintOf, fitSnapshot, missingPermissionText, PrSnapshot, SNAPSHOT_LIMITS, SNAPSHOT_MAX_BYTES } from "./pr-view";

const seen = new Date("2026-11-27T10:00:00Z");
const at = (ms: number) => new Date(seen.getTime() + ms);
const noStatuses = { totalCount: 0, statuses: [] };
const run = (name: string, status: string, conclusion: string | null = null, id = 1) => ({ id, name, status, conclusion });

describe("classifyChecks", () => {
  test("12 empty foreign suites and zero runs read pending within the grace and none after it", () => {
    // The demo repo's head: twelve foreign Apps' suites sit queued with no run, so the check-runs list is empty.
    const demoHead: CheckReport = { runs: [], statuses: noStatuses, required: [] };
    expect(classifyChecks(demoHead, seen, at(DEFAULT_NO_CI_GRACE_MS - 1))).toEqual({ kind: "pending", names: [] });
    expect(classifyChecks(demoHead, seen, at(DEFAULT_NO_CI_GRACE_MS))).toEqual({ kind: "none" });
  });

  test("a base that requires a check keeps zero runs pending past the grace", () => {
    expect(classifyChecks({ runs: [], statuses: noStatuses, required: ["test"] }, seen, at(DEFAULT_NO_CI_GRACE_MS * 10))).toEqual({ kind: "pending", names: ["test"] });
  });

  test("statuses with total_count 0 are ignored", () => {
    const passed = [run("test", "completed", "success")];
    // GitHub's combined status reads pending with no statuses; a phantom pending would hold a green head forever.
    const phantom = { totalCount: 0, statuses: [{ context: "default", state: "pending" }] };
    expect(classifyChecks({ runs: passed, statuses: phantom, required: null }, seen, at(0))).toEqual({ kind: "success", names: ["test"] });
    const real = { totalCount: 1, statuses: [{ context: "ci/legacy", state: "pending" }] };
    expect(classifyChecks({ runs: passed, statuses: real, required: null }, seen, at(0))).toEqual({ kind: "pending", names: ["ci/legacy"] });
  });

  test("a failed run names its check, Bugbot aside, and beats pending runs", () => {
    const report: CheckReport = {
      runs: [run("Cursor Bugbot", "completed", "failure", 9), run("lint", "in_progress", null, 2), run("test", "completed", "failure", 3), run("build", "completed", "skipped", 4)],
      statuses: { totalCount: 1, statuses: [{ context: "deploy", state: "error" }] },
      required: null,
    };
    expect(classifyChecks(report, seen, at(0))).toEqual({ kind: "failure", failed: [{ name: "test", runId: 3 }, { name: "deploy", runId: null }] });
  });

  test("a failed name listed twice is one entry, so the cap of 50 counts names, not runs", () => {
    const twice = Array.from({ length: 60 }, (_, i) => run(`t${i % 30}`, "completed", "failure", i + 1));
    const later = Array.from({ length: 30 }, (_, i) => run(`u${i}`, "completed", "failure", 100 + i));
    const checks = classifyChecks({ runs: [...twice, ...later], statuses: noStatuses, required: null }, seen, at(0));
    const names = checks.kind === "failure" ? checks.failed.map((f) => f.name) : [];
    expect(names).toEqual([...Array.from({ length: 30 }, (_, i) => `t${i}`), ...Array.from({ length: 20 }, (_, i) => `u${i}`)]);
    expect(checks.kind === "failure" && checks.failed[0], "the first run of a name is the one kept").toEqual({ name: "t0", runId: 1 });
  });

  test("Bugbot alone is nothing reported", () => {
    expect(classifyChecks({ runs: [run("Cursor Bugbot", "completed", "success")], statuses: noStatuses, required: [] }, seen, at(DEFAULT_NO_CI_GRACE_MS))).toEqual({ kind: "none" });
  });
});

describe("bugbotReviewOf", () => {
  test("no Bugbot run or a run still going is pending, a neutral or successful run reviewed, and any other conclusion failed", () => {
    expect(bugbotReviewOf([run("test", "completed", "success")])).toEqual({ state: "pending" });
    expect(bugbotReviewOf([run("Cursor Bugbot", "in_progress"), run("Cursor Bugbot", "completed", "neutral", 2)])).toEqual({ state: "pending" });
    expect(bugbotReviewOf([run("Cursor Bugbot", "completed", "neutral")])).toEqual({ state: "reviewed" });
    expect(bugbotReviewOf([run("Cursor Bugbot", "completed", "cancelled")])).toEqual({ state: "failed", conclusion: "cancelled" });
  });
});

const snapshot = (over: Partial<PrSnapshot> = {}): PrSnapshot => ({
  number: 7,
  state: "open",
  draft: false,
  headSha: "a".repeat(40),
  baseRef: "main",
  author: "marshal-factory[bot]",
  mergedSha: null,
  mergedBy: null,
  mergeable: "mergeable",
  checks: { kind: "read", value: { kind: "pending", names: ["test"] } },
  bugbot: { state: "pending" },
  reviews: [],
  files: [{ path: "hello.txt", additions: 1, deletions: 0 }],
  filesTruncated: false,
  ...over,
});

describe("fingerprintOf", () => {
  test("an identical observation keeps its fingerprint", () => {
    const first = snapshot();
    const reordered = Object.fromEntries(Object.entries(snapshot()).reverse()) as PrSnapshot;
    expect(fingerprintOf(reordered)).toBe(fingerprintOf(first));
    expect(fingerprintOf(first)).toMatch(/^[0-9a-f]{16}$/);
    expect(fingerprintOf(snapshot({ checks: { kind: "read", value: { kind: "success", names: ["test"] } } }))).not.toBe(fingerprintOf(first));
    expect(fingerprintOf(snapshot({ state: "closed" }))).not.toBe(fingerprintOf(first));
  });
});

test("a missing grant names what the installation lacks, by the setup page's names", () => {
  expect(missingPermissionText({ grant: "checksRead", needs: ["checks"] })).toBe("The App needs Checks read");
  expect(missingPermissionText({ grant: "checksRead", needs: ["statuses"] })).toBe("The App needs Commit statuses read");
  expect(missingPermissionText({ grant: "checksRead", needs: ["checks", "statuses"] })).toBe("The App needs Checks read and Commit statuses read");
  expect(missingPermissionText({ grant: "logs", needs: [] })).toBe("The App needs Actions read");
});

describe("fitSnapshot", () => {
  const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
  const crowded = (char: string) =>
    snapshot({
      files: Array.from({ length: SNAPSHOT_LIMITS.files }, (_, i) => ({ path: `${i}${char.repeat(Math.floor((SNAPSHOT_LIMITS.path - 4) / char.length))}`, additions: 1, deletions: 0 })),
      reviews: Array.from({ length: SNAPSHOT_LIMITS.reviews }, (_, i) => ({ id: i + 1, by: "jan", human: true, state: "commented" as const, at: "2026-11-27T10:00:00.000Z", body: char.repeat(Math.floor(SNAPSHOT_LIMITS.reviewBody / char.length)) })),
    });

  test.each([
    ["CJK", "漢"],
    ["escape-heavy", '\\"'],
    ["control characters", "\u0001"],
  ])("a %s snapshot at every per-field limit is cut to fit the byte budget and still parses", (_name, char) => {
    const full = crowded(char);
    expect(bytes(full)).toBeGreaterThan(SNAPSHOT_MAX_BYTES);
    expect(PrSnapshot.safeParse(full).success, "over the budget it does not parse").toBe(false);
    const fit = fitSnapshot(full);
    expect(bytes(fit)).toBeLessThanOrEqual(SNAPSHOT_MAX_BYTES);
    expect(PrSnapshot.parse(fit)).toEqual(fit);
    expect(fit.filesTruncated).toBe(true);
  });

  test("a snapshot that fits is unchanged", () => {
    expect(fitSnapshot(snapshot())).toEqual(snapshot());
  });
});

describe("clipText", () => {
  test("a cut never splits a surrogate pair, and NUL and lone surrogates are dropped", () => {
    const body = `${"x".repeat(998)}😀${"y".repeat(10)}`;
    const clipped = clipText(body, 1_000);
    expect(clipped).toBe(`${"x".repeat(998)}…`);
    expect(/\p{Cs}/u.test(clipped), "no lone surrogate").toBe(false);
    expect(clipText(`${"x".repeat(997)}😀${"y".repeat(10)}`, 1_000)).toBe(`${"x".repeat(997)}😀…`);
    expect(clipText("a\u0000b\ud83dc\ude00d😀", 100)).toBe("abcd😀");
  });
});

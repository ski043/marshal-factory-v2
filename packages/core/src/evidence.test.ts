import { describe, expect, test } from "bun:test";
import { type EvidenceCheck, evidenceLine, headEvidence, outputTail, parseSummary, planChecks, runChecks, supersededHead } from "./evidence";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const check = (name: EvidenceCheck["name"], passed: boolean, over: Partial<EvidenceCheck> = {}): EvidenceCheck => ({
  name,
  command: `bun run ${name}`,
  exitCode: passed ? 0 : 1,
  startedAt: new Date(0).toISOString(),
  durationMs: 1500,
  outputTail: passed ? "ok" : "1 failing",
  passed,
  ...over,
});

describe("planChecks", () => {
  const recipe = { setup: ["bun install"], checks: { test: "bun test", build: "bun run build" }, env: [{ name: "STRIPE_KEY", purpose: "tests", required: true }] };

  test("the recipe's checks, in check order", () => {
    expect(planChecks({ recipe, packageJson: null, files: [] })).toEqual({
      source: "recipe",
      setup: ["bun install"],
      checks: [
        { name: "test", command: "bun test" },
        { name: "build", command: "bun run build" },
      ],
      envNames: ["STRIPE_KEY"],
    });
  });

  test("without a recipe, package.json scripts by the lockfile's package manager", () => {
    expect(planChecks({ recipe: null, packageJson: JSON.stringify({ scripts: { lint: "eslint", test: "vitest", dev: "next dev" } }), files: ["bun.lock"] })).toEqual({
      source: "package",
      setup: ["bun install --frozen-lockfile"],
      checks: [
        { name: "test", command: "bun run test" },
        { name: "lint", command: "bun run lint" },
      ],
      envNames: [],
    });
    expect(planChecks({ recipe: null, packageJson: JSON.stringify({ scripts: { test: "jest" } }), files: [] }).checks[0]?.command).toBe("npm run test");
  });

  test("a repo without a lockfile installs with npm install, because npm ci needs one", () => {
    const plan = planChecks({ recipe: null, packageJson: JSON.stringify({ scripts: { test: "jest" } }), files: [] });
    expect(plan.setup).toEqual(["npm install"]);
  });

  test("a broken or missing package.json defines nothing", () => {
    expect(planChecks({ recipe: null, packageJson: "{not json", files: [] }).source).toBe("none");
    expect(planChecks({ recipe: null, packageJson: null, files: [] }).checks).toEqual([]);
  });
});

describe("outputTail", () => {
  test("redacts credentials by name, by shape and by value, and caps the tail", () => {
    const secretValue = "s3cr3t-value-0123456789";
    const tail = outputTail(
      [
        "connecting with STRIPE_KEY=sk_live_abc123456789",
        "token ghp_abcdefghijklmnopqrstuvwxyz0123",
        "Authorization: Bearer abcdefghijklmnop",
        "https://user:hunter2hunter2@example.com/repo.git",
        `the value is ${secretValue} here`,
        ...Array.from({ length: 60 }, (_, i) => `line ${i}`),
      ]
        .reverse()
        .join("\n"),
      { envNames: ["STRIPE_KEY"], secrets: [secretValue] },
    );
    for (const leaked of ["sk_live_abc123456789", "ghp_abcdefghijklmnopqrstuvwxyz0123", "abcdefghijklmnop", "hunter2hunter2", secretValue]) {
      expect(tail, `the tail keeps no ${leaked.slice(0, 6)}…`).not.toContain(leaked);
    }
    expect(tail.split("\n").length).toBeLessThanOrEqual(40);
    expect(tail.length).toBeLessThanOrEqual(4000);
    expect(outputTail("x".repeat(100_000)).length).toBeLessThanOrEqual(4000);
  });
});

describe("headEvidence", () => {
  const at = (minutes: number) => new Date(1_800_000_000_000 + minutes * 60_000);
  const planned = (...names: EvidenceCheck["name"][]) => names.map((name) => ({ name, command: `bun run ${name}` }));
  const ev = (sha: string, over: Partial<Parameters<typeof headEvidence>[0][number]> = {}) => ({
    sha,
    clean: true,
    producer: "agent" as const,
    source: "package" as const,
    checks: [check("test", true), check("lint", true)],
    recordedAt: at(0),
    ...over,
  });

  test("the latest run at the head wins, whatever order the rows arrive in", () => {
    const earlierFailed = ev(SHA_A, { checks: [check("test", false), check("lint", true)], recordedAt: at(1) });
    const laterPassed = ev(SHA_A, { recordedAt: at(2) });
    expect(headEvidence([earlierFailed, laterPassed], SHA_A, null).state).toBe("verified");
    expect(headEvidence([laterPassed, earlierFailed], SHA_A, null).state).toBe("verified");
  });

  test("verified, missing, stale and dirty", () => {
    expect(headEvidence([ev(SHA_A)], SHA_A, null)).toEqual({ state: "verified", sha: SHA_A, passed: 2, total: 2, producer: "agent" });
    expect(headEvidence([], SHA_A, null)).toEqual({ state: "missing" });
    expect(headEvidence([ev(SHA_B), ev("c".repeat(40), { recordedAt: at(5) })], SHA_A, null)).toEqual({ state: "stale", sha: "c".repeat(40) });
    expect(headEvidence([ev(SHA_A, { clean: false })], SHA_A, null)).toEqual({ state: "dirty", sha: SHA_A });
  });

  test("failed checks, a failed setup named setup", () => {
    expect(headEvidence([ev(SHA_A, { checks: [check("test", true), check("lint", false)] })], SHA_A, null)).toEqual({ state: "failed", sha: SHA_A, failed: ["lint"], passed: 1, total: 2 });
    expect(headEvidence([ev(SHA_A, { checks: [check("custom", false), check("test", false)] })], SHA_A, null)).toEqual({ state: "failed", sha: SHA_A, failed: ["setup", "test"], passed: 0, total: 2 });
  });

  test("the recipe's checks are required, commands included", () => {
    expect(headEvidence([ev(SHA_A)], SHA_A, planned("test", "lint", "build"))).toEqual({ state: "incomplete", sha: SHA_A, missing: ["build"] });
    expect(headEvidence([ev(SHA_A)], SHA_A, planned("test", "lint"))).toEqual({ state: "verified", sha: SHA_A, passed: 2, total: 2, producer: "agent" });
    expect(headEvidence([ev(SHA_A, { checks: [check("test", true, { command: "true" }), check("lint", true)] })], SHA_A, planned("test", "lint"))).toEqual({
      state: "untrusted",
      sha: SHA_A,
      mismatched: ["test"],
    });
  });

  test("whitespace around a command and the setup step aren't compared", () => {
    expect(headEvidence([ev(SHA_A, { checks: [check("test", true, { command: " bun run test " }), check("lint", true)] })], SHA_A, planned("test", "lint")).state).toBe("verified");
    expect(headEvidence([ev(SHA_A, { checks: [check("custom", true, { command: "bun install" }), check("test", true), check("lint", true)] })], SHA_A, planned("test", "lint")).state).toBe(
      "verified",
    );
  });

  test("no checks at all", () => {
    expect(headEvidence([ev(SHA_A)], SHA_A, [])).toEqual({ state: "no_checks" });
    expect(headEvidence([ev(SHA_A, { source: "none", checks: [] })], SHA_A, null)).toEqual({ state: "no_checks" });
  });
});

describe("evidenceLine", () => {
  const summary = (over: Record<string, unknown> = {}) =>
    parseSummary({
      sha: SHA_A,
      attempt: 1,
      clean: true,
      producer: "agent",
      source: "package",
      at: new Date(0).toISOString(),
      checks: [
        { name: "test", passed: true, exitCode: 0, durationMs: 1 },
        { name: "lint", passed: true, exitCode: 0, durationMs: 1 },
      ],
      ...over,
    });

  test("what a card says about the latest evidence", () => {
    expect(evidenceLine(summary(), SHA_A, { expected: true })).toEqual({ text: "Verified at aaaaaaa · 2/2 checks", tone: "success" });
    expect(evidenceLine(summary(), SHA_B, { expected: true })).toEqual({ text: "Not verified at head", tone: "warning" });
    expect(evidenceLine(null, null, { expected: true })).toEqual({ text: "Not verified at head", tone: "warning" });
    expect(evidenceLine(null, null, { expected: false })).toBeNull();
    expect(evidenceLine(summary({ clean: false }), SHA_A, { expected: true })?.text).toBe("Not verified at aaaaaaa · uncommitted changes");
    expect(evidenceLine(summary({ checks: [{ name: "test", passed: false, exitCode: 1, durationMs: 1 }] }), null, { expected: true })?.text).toBe("Checks failed at aaaaaaa · 0/1 check");
  });
});

describe("runChecks", () => {
  test("runs every check after a failure, records a failed setup first, and times each with the given clock", async () => {
    const ran: string[] = [];
    let clock = 1_000;
    const results = await runChecks(
      { setup: ["bun install"], checks: [{ name: "test", command: "bun test" }, { name: "lint", command: "bun run lint" }], envNames: [] },
      async (command) => {
        ran.push(command);
        clock += 250;
        return command === "bun run lint" ? { exitCode: 0, output: "clean" } : { exitCode: 1, output: "boom" };
      },
      { now: () => clock },
    );
    expect(ran).toEqual(["bun install", "bun test", "bun run lint"]);
    expect(results.map((r) => [r.name, r.passed, r.durationMs])).toEqual([
      ["custom", false, 250],
      ["test", false, 250],
      ["lint", true, 250],
    ]);
  });
});

test("a head is superseded only once its checks started and another head's started after them", () => {
  expect(supersededHead(["a", "b"], "a")).toBe(true);
  expect(supersededHead(["a", "b"], "b")).toBe(false);
  expect(supersededHead(["a"], "b"), "a result whose start is not recorded yet").toBe(false);
  expect(supersededHead(["a", "b", "a"], "a"), "a head pushed again").toBe(false);
});

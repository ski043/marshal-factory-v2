import { describe, expect, test } from "bun:test";
import { scriptsOf, trustedEdits } from "./trusted-checks";

const scripts = (over: Record<string, string> = {}) => ({ test: "vitest", lint: "eslint .", dev: "next dev", ...over });
const recipeChecks = [{ name: "test" as const, command: "bun run test" }];
const edits = (files: string[], base: Record<string, string> | null = scripts(), head: Record<string, string> | null = scripts(), required: typeof recipeChecks | null = recipeChecks) =>
  trustedEdits({ files, required, base, head });

describe("trustedEdits", () => {
  test("an ordinary change edits nothing the factory trusts", () => {
    expect(edits(["src/a.ts"])).toEqual([]);
  });

  test("the recipe and CI workflows", () => {
    expect(edits([".factory/setup.json"])[0]).toMatch(/edits the recipe the factory trusts: \.factory\/setup\.json/);
    expect(edits([".github/workflows/ci.yml"])[0]).toMatch(/edits CI workflows \(\.github\/workflows\/ci\.yml\)/);
  });

  test("the scripts a check runs, but not other scripts or dependencies", () => {
    expect(edits(["package.json"], scripts(), scripts({ test: "true" }))).toEqual(["The pull request edits the check scripts the factory trusts: package.json scripts.test."]);
    expect(edits(["package.json"], scripts(), scripts({ dev: "vite" }))).toEqual([]);
    expect(edits(["package.json"])).toEqual([]);
  });

  test("scripts the used scripts call, or the head adds, count", () => {
    const chained = { test: "bun run unit", unit: "vitest" };
    expect(edits(["package.json"], scripts(chained), scripts({ ...chained, unit: "true" }))[0]).toMatch(/scripts\.unit\./);
    expect(edits(["package.json"], scripts(chained), scripts({ ...chained, test: "bun run unit && bun run extra", extra: "true" }))[0]).toMatch(/scripts\.extra, package\.json scripts\.test\./);
    expect(edits(["package.json"], { test: "vitest" }, { test: "vitest", build: "true" }, null)[0]).toMatch(/scripts\.build\./);
  });

  test("without a recipe the scripts named like the checks count", () => {
    expect(edits(["package.json"], scripts(), scripts({ lint: "true" }), null)[0]).toMatch(/scripts\.lint\./);
  });

  test("an unreadable head is a handover, not a pass", () => {
    expect(edits(["package.json"], scripts(), null)[0]).toMatch(/couldn't be compared/);
  });
});

test("scriptsOf reads string scripts and refuses what isn't JSON", () => {
  expect(scriptsOf(JSON.stringify({ scripts: { test: "vitest", odd: 3 } }))).toEqual({ test: "vitest" });
  expect(scriptsOf("{")).toBeNull();
  expect(scriptsOf(null)).toBeNull();
});

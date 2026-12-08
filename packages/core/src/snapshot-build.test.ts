import { describe, expect, test } from "bun:test";
import { ProvisionHash, RepoFullName, SandboxGroupId } from "./ids";
import { type Recipe, RecipeHash } from "./recipe";
import { snapshotBuildState, truncatedWarmFiles, WarmKey, warmBuildKey, warmFileLines, warmKeyText, warmRebuildKey } from "./snapshot-build";

const recipe: Recipe = { setup: ["bun install"], checks: {} };
const tree = [
  { path: "src/a.ts", sha: "a1" },
  { path: "bun.lock", sha: "b1" },
  { path: "apps/web/package-lock.json", sha: "c1" },
  { path: ".factory/setup.json", sha: "d1" },
];
const parts = { provisionHash: ProvisionHash.parse("1".repeat(64)), groupId: SandboxGroupId.parse("sbg-one"), recipeHash: RecipeHash.parse("2".repeat(64)), warmFiles: "f".repeat(64) };

describe("warm key", () => {
  test("names only the files the warm key matches, sorted, with their blob shas", () => {
    expect(warmFileLines(recipe, tree)).toEqual([".factory/setup.json:d1", "apps/web/package-lock.json:c1", "bun.lock:b1"]);
  });

  test("a push that changes only unrelated files leaves the lines alone, and a lockfile or recipe change moves them", () => {
    const before = warmFileLines(recipe, tree);
    expect(warmFileLines(recipe, [...tree.slice(1), { path: "src/a.ts", sha: "a2" }, { path: "src/new.ts", sha: "n1" }])).toEqual(before);
    expect(warmFileLines(recipe, tree.map((f) => (f.path === "bun.lock" ? { ...f, sha: "b2" } : f)))).not.toEqual(before);
    expect(warmFileLines(recipe, tree.map((f) => (f.path === ".factory/setup.json" ? { ...f, sha: "d2" } : f)))).not.toEqual(before);
  });

  test("a recipe's own warm key replaces the default lockfiles", () => {
    expect(warmFileLines({ ...recipe, warmKey: ["src/**"] }, tree)).toEqual([".factory/setup.json:d1", "src/a.ts:a1"]);
  });

  test("the key text changes with the base, the group, the recipe and the files, and with nothing else", () => {
    const text = warmKeyText(parts);
    expect(warmKeyText({ ...parts })).toBe(text);
    expect(warmKeyText({ ...parts, provisionHash: ProvisionHash.parse("3".repeat(64)) })).not.toBe(text);
    expect(warmKeyText({ ...parts, groupId: SandboxGroupId.parse("sbg-two") })).not.toBe(text);
    expect(warmKeyText({ ...parts, recipeHash: RecipeHash.parse("4".repeat(64)) })).not.toBe(text);
    expect(warmKeyText({ ...parts, warmFiles: truncatedWarmFiles("abc") })).not.toBe(text);
  });

  test("build keys move on with each settled build and each hour; a rebuild is keyed by its request", () => {
    const key = WarmKey.parse("9".repeat(64));
    const at = new Date("2026-12-08T10:15:00Z");
    const repo = RepoFullName.parse("acme/web");
    expect(warmBuildKey(repo, key, parts.groupId, 0, at)).toBe(`buildWarmSnapshot:acme/web:999999999999:sbg-one:0:${Math.floor(at.getTime() / 3_600_000)}`);
    expect(warmBuildKey(repo, key, parts.groupId, 1, at)).not.toBe(warmBuildKey(repo, key, parts.groupId, 0, at));
    expect(warmRebuildKey("req-1")).toBe("buildWarmSnapshot:rebuild:req-1");
  });

  test("a key stops being built after three failures in a row and is ready once any build is", () => {
    expect(snapshotBuildState(["failed", "failed"])).toEqual({ kind: "missing", failures: 2 });
    expect(snapshotBuildState(["failed", "failed", "failed"])).toEqual({ kind: "exhausted", failures: 3 });
    expect(snapshotBuildState(["failed", "ready"])).toEqual({ kind: "ready" });
  });
});

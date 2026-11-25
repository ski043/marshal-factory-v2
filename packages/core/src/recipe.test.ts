import { describe, expect, test } from "bun:test";
import { globToRegExp } from "./globs";
import { buildScript, canonicalRecipe, missingEnv, parseCheckResults, parseRecipe, logExcerpt, UNMERGED_RECIPE_PATH, warmKeyTouched } from "./recipe";

const valid = { system: ["libvips-dev"], runtimes: { node: "22", bun: "1.4.4" }, setup: ["bun install --frozen-lockfile"], checks: { test: "bun test", lint: "bun run lint" } };
const parsed = parseRecipe(JSON.stringify(valid));
if (!parsed.ok) throw new Error(`the fixture recipe must parse: ${parsed.error}`);
const recipe = parsed.recipe;

describe("parseRecipe", () => {
  test("refuses what is not a recipe, naming why", () => {
    expect(parseRecipe("{")).toEqual({ ok: false, error: ".factory/setup.json is not valid JSON." });
    expect(parseRecipe(JSON.stringify({ ...valid, services: ["postgres"] }))).toMatchObject({ ok: false, error: expect.stringMatching(/services, which the factory does not run yet/) });
  });

  test.each([
    ["an apt name that is not one", { ...valid, system: ["libvips-dev; rm -rf /"] }],
    ["a runtime pin that is not a version", { ...valid, runtimes: { node: "latest" } }],
    ["a check other than the four", { ...valid, checks: { e2e: "x" } }],
    ["an env name that is not an identifier", { ...valid, env: [{ name: "BAD-NAME", purpose: "", required: true }] }],
    ["a recipe without setup", { checks: {} }],
  ])("refuses %s", (_, input) => {
    expect(parseRecipe(JSON.stringify(input)).ok).toBe(false);
  });

  test("key order does not change the canonical form", () => {
    const reordered = parseRecipe(JSON.stringify({ checks: valid.checks, setup: valid.setup, runtimes: { bun: "1.4.4", node: "22" }, system: valid.system }));
    expect(reordered.ok && canonicalRecipe(reordered.recipe)).toBe(canonicalRecipe(recipe));
    expect(canonicalRecipe({ ...recipe, setup: ["bun install"] })).not.toBe(canonicalRecipe(recipe));
  });
});

describe("warm key", () => {
  test("the default warm key covers lockfiles in any directory, and the recipe itself always counts", () => {
    expect(warmKeyTouched(recipe, ["src/a.ts"])).toBe(false);
    expect(warmKeyTouched(recipe, ["apps/web/bun.lock"])).toBe(true);
    expect(warmKeyTouched(recipe, [".factory/setup.json"])).toBe(true);
  });

  test("a recipe's own warmKey replaces the defaults", () => {
    expect(warmKeyTouched({ ...recipe, warmKey: ["deps/**"] }, ["bun.lock"])).toBe(false);
    expect(warmKeyTouched({ ...recipe, warmKey: ["deps/**"] }, ["deps/x.txt"])).toBe(true);
  });

  test("without a recipe the defaults apply", () => {
    expect(warmKeyTouched(undefined, ["go.sum"])).toBe(true);
  });
});

describe("buildScript", () => {
  const script = buildScript(recipe, "/work/repo", { checks: true });

  test("installs system packages and stops at a failing setup command", () => {
    expect(script).toContain("apt-get install -y --no-install-recommends libvips-dev || exit 10");
    expect(script).toContain('echo YnVuIGluc3RhbGwgLS1mcm96ZW4tbG9ja2ZpbGU= | base64 -d)" || exit 20');
  });

  test("encodes commands as UTF-8 base64", () => {
    expect(buildScript({ setup: ["echo héllo ✓"], checks: {} }, "/r", { checks: false })).toContain("echo ZWNobyBow6lsbG8g4pyT | base64 -d");
  });

  test("records check exit codes only when asked to run checks", () => {
    expect(script).toContain("printf '%s\\t%s\\n' test $? >> /work/onboarding/checks.tsv");
    expect(buildScript(recipe, "/work/repo", { checks: false })).not.toContain("checks.tsv");
  });

  test("reads check results back, ignoring unknown checks", () => {
    expect(parseCheckResults("test\t0\nlint\t1\nbogus\t0\n", recipe)).toEqual([
      { name: "test", command: "bun test", ok: true },
      { name: "lint", command: "bun run lint", ok: false, note: "exited 1" },
    ]);
  });
});

test("logExcerpt removes named env values, tokens and URL credentials", () => {
  const leaky = "DATABASE_URL=postgres://u:hunter2@h/db\nAuthorization: Bearer abcdefghijklmnop\nghp_abcdefghijklmnopqrstuvwxyz0123\nok line";
  const redacted = logExcerpt(leaky, ["DATABASE_URL"]);
  expect(redacted).not.toMatch(/hunter2|abcdefghijklmnop|ghp_/);
  expect(redacted).toContain("ok line");
});

test("missingEnv lists required env names without a saved secret", () => {
  const withEnv = { ...recipe, env: [{ name: "STRIPE_KEY", purpose: "tests", required: true }, { name: "OPTIONAL", purpose: "", required: false }] };
  expect(missingEnv(withEnv, [])).toEqual(["STRIPE_KEY"]);
  expect(missingEnv(withEnv, ["STRIPE_KEY"])).toEqual([]);
});

test("the unmerged recipe lives under /factory in the sandbox", () => {
  expect(UNMERGED_RECIPE_PATH).toBe("/factory/recipe.json");
});

describe("globs", () => {
  test("** spans zero or more directories", () => {
    expect(globToRegExp("**/migrations/**").test("db/migrations/001.sql")).toBe(true);
    expect(globToRegExp("**/migrations/**").test("migrations/1.sql")).toBe(true);
  });

  test("a plain name matches at the root only, and * stays inside one directory", () => {
    expect(globToRegExp("vercel.json").test("apps/vercel.json")).toBe(false);
    expect(globToRegExp("*.ts").test("a/b.ts")).toBe(false);
    expect(globToRegExp("*.ts").test("b.ts")).toBe(true);
  });
});

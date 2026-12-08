import { describe, expect, test } from "bun:test";
import { globToRegExp } from "./globs";
import { buildScript, buildStepOf, canonicalRecipe, missingEnv, parseCheckResults, parseRecipe, logExcerpt, recipeEgress, SETUP_EXCERPT_MAX, setupExcerpt, UNMERGED_RECIPE_PATH, warmKeyTouched } from "./recipe";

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

describe("hosts", () => {
  test("takes lowercase domain names", () => {
    expect(parseRecipe(JSON.stringify({ ...valid, hosts: ["pypi.org", "npm.pkg.github.com", "files.xn--80ak6aa92e.com"] })).ok).toBe(true);
  });

  test.each([
    ["a wildcard", "*.example.com"],
    ["an IPv4 address", "10.0.0.1"],
    ["an IPv6 address", "::1"],
    ["a single label", "localhost"],
    ["uppercase", "PyPI.org"],
    ["a scheme", "https://pypi.org"],
    ["a port", "pypi.org:443"],
    ["a path", "pypi.org/simple"],
    ["a trailing dot", "pypi.org."],
  ])("refuses %s", (_, name) => {
    expect(parseRecipe(JSON.stringify({ ...valid, hosts: [name] }))).toMatchObject({ ok: false, error: expect.stringMatching(/^\.factory\/setup\.json: hosts\.0: Name a host/) });
  });

  test("refuses more than 30", () => {
    const hosts = Array.from({ length: 31 }, (_, i) => `h${i}.example.com`);
    expect(parseRecipe(JSON.stringify({ ...valid, hosts })).ok).toBe(false);
    expect(parseRecipe(JSON.stringify({ ...valid, hosts: hosts.slice(0, 30) })).ok).toBe(true);
  });
});

describe("recipeEgress", () => {
  const bare = { setup: [], checks: {} };

  test("a recipe with no hosts, runtimes or system packages needs nothing more", () => {
    expect(recipeEgress(bare)).toEqual([]);
  });

  test("each pinned runtime adds the hosts its installer downloads from", () => {
    expect(recipeEgress({ ...bare, runtimes: { node: "22" } })).toEqual(["deb.debian.org", "deb.nodesource.com"]);
    expect(recipeEgress({ ...bare, runtimes: { bun: "1.4.4" } })).toEqual(["bun.sh", "github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"]);
    expect(recipeEgress({ ...bare, runtimes: { python: "3.12" } })).toEqual(["astral.sh", "github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com", "releases.astral.sh"]);
  });

  test("system packages add the Debian mirror, and an empty list adds nothing", () => {
    expect(recipeEgress({ ...bare, system: ["libvips-dev"] })).toEqual(["deb.debian.org"]);
    expect(recipeEgress({ ...bare, system: [] })).toEqual([]);
  });

  test("the recipe's own hosts come through, sorted and without repeats", () => {
    expect(recipeEgress({ ...bare, hosts: ["pypi.org", "github.com"], runtimes: { bun: "1.4.4" }, system: ["git"] })).toEqual([
      "bun.sh",
      "deb.debian.org",
      "github.com",
      "objects.githubusercontent.com",
      "pypi.org",
      "release-assets.githubusercontent.com",
    ]);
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
  const script = buildScript(recipe, "/work/repo", { checks: true, user: null });

  test("installs system packages and stops at a failing setup command, naming its exit code", () => {
    expect(script).toContain("apt-get install -y --no-install-recommends libvips-dev || exit 10");
    expect(script).toContain('echo YnVuIGluc3RhbGwgLS1mcm96ZW4tbG9ja2ZpbGU= | base64 -d)" || { st=$?; echo "== setup 1 exited $st"; exit 20; }');
  });

  test("with a user, setup and check commands run as that user and installs stay root's", () => {
    const lines = buildScript(recipe, "/workspace/D1", { checks: true, user: "runner" }).split("\n");
    expect(lines).toContain('as_agent() { runuser -u runner -- env HOME="$agent_home" USER=runner LOGNAME=runner "$@"; }');
    expect(lines.filter((line) => line.includes("bash -c") && !line.startsWith("as_agent "))).toEqual([]);
    expect(lines.filter((line) => line.startsWith("as_agent "))).toHaveLength(3);
    expect(lines.find((line) => line.startsWith("apt-get update && apt-get install"))).toBeDefined();
    expect(() => buildScript(recipe, "/r", { checks: false, user: "runner; rm -rf /" })).toThrow("is not a user name");
  });

  test("moves Debian's apt sources to HTTPS before anything runs apt, and only then", () => {
    const rewrite = (r: typeof recipe) => buildScript(r, "/r", { checks: false, user: null }).split("\n").findIndex((line) => line.includes("https://deb.debian.org/"));
    const lines = script.split("\n");
    expect(rewrite(recipe)).toBeGreaterThan(-1);
    expect(rewrite(recipe)).toBeLessThan(lines.findIndex((line) => line.startsWith("apt-get update")));
    expect(rewrite({ setup: ["true"], checks: {}, runtimes: { node: "22" } })).toBeGreaterThan(-1);
    expect(rewrite({ setup: ["true"], checks: {}, runtimes: { bun: "1.4.4" } })).toBe(-1);
  });

  test("names each exit code's step, the timeout's included", () => {
    expect([10, 20, 124, 137, 3].map(buildStepOf)).toEqual(["installing the system packages failed", "a setup command failed", "setup ran past its time limit", "setup was killed", "setup exited 3"]);
  });

  test("encodes commands as UTF-8 base64", () => {
    expect(buildScript({ setup: ["echo héllo ✓"], checks: {} }, "/r", { checks: false, user: null })).toContain("echo ZWNobyBow6lsbG8g4pyT | base64 -d");
  });

  test("records check exit codes only when asked to run checks", () => {
    expect(script).toContain("printf '%s\\t%s\\n' test $? >> /work/onboarding/checks.tsv");
    expect(buildScript(recipe, "/work/repo", { checks: false, user: null })).not.toContain("checks.tsv");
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

test("a setup excerpt is storable in jsonb: no NUL, no lone surrogate, even where the tail cuts a pair", () => {
  const recipe = { setup: ["true"], checks: {} };
  const excerpt = setupExcerpt(`nul\u0000 lone\ud800 ${"😀".repeat(SETUP_EXCERPT_MAX / 2)}a`, recipe);
  expect(excerpt).not.toMatch(/\u0000|\p{Cs}/u);
  expect(excerpt.length).toBeLessThanOrEqual(SETUP_EXCERPT_MAX);
  expect(setupExcerpt("a\u0000b\udc00c", recipe)).toBe("abc");
});

test("a NUL inside a token cannot split it past the setup excerpt's redaction", () => {
  const token = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
  const excerpt = setupExcerpt(`using ${token.slice(0, 8)}\u0000${token.slice(8)}\nAPI_TOKEN=sec\u0000ret-value`, { setup: ["true"], checks: {}, env: [{ name: "API_TOKEN", purpose: "", required: true }] });
  expect(excerpt).not.toContain(token);
  expect(excerpt).not.toContain("secret-value");
});

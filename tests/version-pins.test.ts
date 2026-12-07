import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { versionIs } from "@factory/core";

const matches = (grep: string, line: string) => Bun.spawnSync(["bash", "-c", `printf '%s\\n' "$1" | ${grep}`, "_", line]).exitCode === 0;

describe("runtime version pins in the setup script", () => {
  test.each([
    ["", "1.2.9", "1.2.9", true],
    ["", "1.2", "1.2.9", true],
    ["", "1.2", "1.20.0", false],
    ["", "1.2.9", "1.2.90", false],
    ["Python ", "3.12", "Python 3.12.4", true],
    ["Python ", "3.12", "Python 3.120.1", false],
    ["Python ", "3.12", "Python 3.1", false],
  ])("pin %p%p against %p matches: %p", (prefix, pin, line, expected) => {
    expect(matches(versionIs(prefix, pin), line), `${pin} vs ${line}`).toBe(expected);
  });
});

const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const;
const EXACT_VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
const WORKSPACE_REFERENCE = "workspace:*";

describe("dependency pins", () => {
  test("the web app pins motion at exactly 14.12.0, the release the board's motion was checked against", async () => {
    const pkg = (await Bun.file(new URL("../apps/web/package.json", import.meta.url)).json()) as { dependencies: Record<string, string> };
    expect(pkg.dependencies.motion).toBe("14.12.0");
  });

  test("every package.json pins each dependency to an exact version or a workspace reference", async () => {
    const root = join(import.meta.dir, "..");
    const manifests = ["package.json", ...new Bun.Glob("{apps,packages}/*/package.json").scanSync({ cwd: root })];
    const ranges: string[] = [];
    for (const manifest of manifests) {
      const pkg = (await Bun.file(join(root, manifest)).json()) as Partial<Record<(typeof DEPENDENCY_FIELDS)[number], Record<string, string>>>;
      for (const field of DEPENDENCY_FIELDS) {
        for (const [name, version] of Object.entries(pkg[field] ?? {})) {
          if (version !== WORKSPACE_REFERENCE && !EXACT_VERSION.test(version)) ranges.push(`${manifest} ${field}.${name}: ${version}`);
        }
      }
    }
    expect(manifests.length).toBeGreaterThan(1);
    expect(ranges).toEqual([]);
  });
});

import { describe, expect, test } from "bun:test";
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

describe("dependency pins", () => {
  test("the web app pins motion at exactly 14.12.0, the release the board's motion was checked against", async () => {
    const pkg = (await Bun.file(new URL("../apps/web/package.json", import.meta.url)).json()) as { dependencies: Record<string, string> };
    expect(pkg.dependencies.motion).toBe("14.12.0");
  });
});

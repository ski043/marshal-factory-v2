import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

const ROOT = join(import.meta.dir, "..");

const markdownFiles = Bun.spawnSync(["git", "ls-files", "--cached", "--others", "--exclude-standard", "*.md"], {
  cwd: ROOT,
  env: { ...process.env },
})
  .stdout.toString()
  .split("\n")
  .filter((path) => path !== "" && existsSync(join(ROOT, path)));

function relativeLinkTargets(markdown: string): string[] {
  const withoutCode = markdown.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "");
  return [...withoutCode.matchAll(/\]\(([^)\s]+)\)/g)]
    .map((match) => match[1]!)
    .filter((target) => !/^[a-z]+:/i.test(target) && !target.startsWith("#"))
    .map((target) => target.split("#")[0]!);
}

function isGitIgnored(path: string): boolean {
  return [path, `${path}/`].some(
    (candidate) => Bun.spawnSync(["git", "check-ignore", "-q", candidate], { cwd: ROOT, env: { ...process.env } }).exitCode === 0,
  );
}

function backtickedRepoPaths(markdown: string): string[] {
  return [...markdown.matchAll(/`((?:apps|packages|docs|tests)\/[^`*<>\s]+)`/g)].map((match) => match[1]!);
}

describe("docs links", () => {
  test("every relative link in a markdown file points at a file that exists", () => {
    const broken = markdownFiles.flatMap((file) =>
      relativeLinkTargets(readFileSync(join(ROOT, file), "utf8"))
        .filter((target) => !existsSync(join(ROOT, dirname(file), target)))
        .map((target) => `${file} -> ${target}`),
    );
    expect(broken).toEqual([]);
  });

  test.each(["AGENTS.md", "docs/conventions.md"])("every repo path that %s names in backticks exists", (file) => {
    const missing = backtickedRepoPaths(readFileSync(join(ROOT, file), "utf8")).filter(
      (path) => !existsSync(join(ROOT, path)) && !isGitIgnored(path),
    );
    expect(missing).toEqual([]);
  });
});

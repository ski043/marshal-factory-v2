import { afterAll, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const parent = mkdtempSync(`${tmpdir()}/driver build-`);
afterAll(() => rmSync(parent, { recursive: true, force: true }));

test("the driver builds and its default bundle loads from a checkout path with a space", () => {
  const checkout = `${parent}/Factory V2`;
  const copy = `${checkout}/packages/driver`;
  for (const part of ["package.json", "scripts", "src"]) cpSync(`${REPO}packages/driver/${part}`, `${copy}/${part}`, { recursive: true });
  symlinkSync(`${REPO}node_modules`, `${checkout}/node_modules`);

  const build = Bun.spawnSync(["bun", `${copy}/scripts/build.ts`], { stdout: "pipe", stderr: "pipe" });
  expect(build.stderr.toString()).toBe("");
  expect(build.exitCode).toBe(0);
  expect(existsSync(`${copy}/dist/driver.mjs`)).toBe(true);
  expect(existsSync(`${copy}/dist/report-mcp.mjs`)).toBe(true);

  const sha = /driver bundle ([0-9a-f]{12})/.exec(build.stdout.toString())?.[1];
  const load = Bun.spawnSync(["bun", "-e", `import { loadDriverBundle } from ${JSON.stringify(`${copy}/src/host.ts`)}; console.log(loadDriverBundle().sha12);`], { stdout: "pipe", stderr: "pipe" });
  expect(load.stderr.toString()).toBe("");
  expect(load.stdout.toString().trim()).toBe(sha ?? "no sha in the build output");
});

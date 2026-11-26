import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { runBuildBaseSnapshot } from "./base-snapshot";

test("the task fails fast, naming each missing variable, before it calls anything", async () => {
  await expect(runBuildBaseSnapshot("trn-test", { DATABASE_URL: "postgres://x" })).rejects.toThrow("buildBaseSnapshot needs RENDER_API_KEY in the environment");
  await expect(runBuildBaseSnapshot("trn-test", {})).rejects.toThrow("needs RENDER_API_KEY and DATABASE_URL");
});

test("the base snapshot pins the same Bun as the Workflow service", () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  const sandboxBun = read("../../../packages/sandbox/provision/base.sh").match(/^BUN_VERSION=(\S+)$/m)?.[1] ?? "unpinned";
  const serviceBuns = [...read("../../../render.yaml").matchAll(/key: BUN_VERSION\n\s+value: (\S+)/g)].map((match) => match[1]);
  expect(sandboxBun).toMatch(/^\d+\.\d+\.\d+$/);
  expect(serviceBuns.length).toBeGreaterThan(0);
  for (const pin of serviceBuns) expect(pin).toBe(sandboxBun);
});

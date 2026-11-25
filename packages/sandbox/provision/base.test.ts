import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const script = readFileSync(new URL("./base.sh", import.meta.url), "utf8");
const pin = (name: string) => new RegExp(`^${name}=(\\S+)$`, "m").exec(script)?.[1];
const lock = JSON.parse(/<<'LOCK'\n([\s\S]*?)\nLOCK\n/.exec(script)?.[1] ?? "null") as {
  lockfileVersion: number;
  packages: Record<string, { version?: string; resolved?: string; integrity?: string; dependencies?: Record<string, string> }>;
};

test("the embedded lockfile pins exactly base.sh's versions, so a bump without a new lock fails here instead of in npm ci", () => {
  expect(lock.lockfileVersion).toBe(3);
  expect(lock.packages[""]?.dependencies, "regenerate the LOCK heredoc: write_manifest's package.json into an empty dir, `npm install --package-lock-only --ignore-scripts`, paste package-lock.json").toEqual({
    "@agentclientprotocol/claude-agent-acp": pin("CLAUDE_AGENT_ACP_VERSION")!,
    "@agentclientprotocol/sdk": pin("ACP_SDK_VERSION")!,
    bun: pin("BUN_VERSION")!,
  });
  expect(lock.packages["node_modules/@agentclientprotocol/claude-agent-acp"]?.version).toBe(pin("CLAUDE_AGENT_ACP_VERSION")!);
  expect(lock.packages["node_modules/@agentclientprotocol/sdk"]?.version).toBe(pin("ACP_SDK_VERSION")!);
  expect(lock.packages["node_modules/bun"]?.version).toBe(pin("BUN_VERSION")!);
});

test("every locked package comes from the npm registry with an integrity hash", () => {
  const unpinned = Object.entries(lock.packages).filter(([path, p]) => path !== "" && !(p.resolved?.startsWith("https://registry.npmjs.org/") && p.integrity?.startsWith("sha512-")));
  expect(unpinned.map(([path]) => path)).toEqual([]);
});

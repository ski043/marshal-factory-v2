import { TurnId } from "@factory/core";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { BUILD_SCRIPT } from "../../../scripts/build";
import { bundlePaths, DRIVER_PROTOCOL, type TurnInput, type TurnPaths, turnPaths } from "../../protocol";
import { fileURLToPath } from "node:url";

export const WRITER = fileURLToPath(new URL("./writer.ts", import.meta.url));
export const CLAIMER = fileURLToPath(new URL("./claimer.ts", import.meta.url));
export const STUBBORN_AGENT = fileURLToPath(new URL("./stubborn-agent.ts", import.meta.url));
export const LEAKY_AGENT = fileURLToPath(new URL("./leaky-agent.ts", import.meta.url));
export const HOSTILE_AGENT = fileURLToPath(new URL("./hostile-agent.mjs", import.meta.url));
export const FIXTURE_LLM_TOKEN = `sft1.dHVybg.${"A".repeat(43)}`;
export const ENV_AGENT = fileURLToPath(new URL("./env-agent.ts", import.meta.url));

export function alive(pid: number): boolean {
  const stat = Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)], { stdout: "pipe" }).stdout.toString().trim();
  return stat !== "" && !stat.startsWith("Z");
}

export async function driverRoot() {
  const root = mkdtempSync(`${tmpdir()}/driver-root-`);
  const bundle = bundlePaths(root, "test");
  // Bun.build inside the test runner can't read workspace sources (bun 1.2.9), so the bundle builds in its own process.
  const build = Bun.spawnSync(["bun", BUILD_SCRIPT, bundle.dir], { stderr: "pipe" });
  if (build.exitCode !== 0) throw new Error(`building the driver failed: ${build.stderr.toString()}`);
  const workspace = `${root}/workspace`;
  mkdirSync(`${workspace}/demo`, { recursive: true });
  let n = 0;
  return {
    root,
    bundle,
    workspace,
    turn(input = false): { turn: TurnId; paths: TurnPaths } {
      const turn = TurnId.parse(`turn_${process.pid}_${n++}`);
      const paths = turnPaths(root, turn);
      mkdirSync(paths.control, { recursive: true });
      if (input) {
        const fields: TurnInput = { protocol: DRIVER_PROTOCOL, turn_id: turn, input_id: turn, prompt: "p", resume: null, cwd: "/workspace/demo", model: null, harness: "claude", auth: { kind: "proxy", base_url: "https://factory.test/api/llm", token: FIXTURE_LLM_TOKEN } };
        writeFileSync(paths.input, JSON.stringify(fields));
      }
      return { turn, paths };
    },
    dispose: () => rmSync(root, { recursive: true, force: true }),
  };
}

export type DriverRoot = Awaited<ReturnType<typeof driverRoot>>;

export async function runDriverCommand(root: DriverRoot, args: (string | number)[], env: Record<string, string> = {}) {
  const child = Bun.spawn(["node", root.bundle.driver, ...args.map(String)], { env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { stdout, stderr, exitCode };
}

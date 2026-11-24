import { TurnId } from "@factory/core";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { BUILD_SCRIPT } from "../../../scripts/build";
import { bundlePaths, DRIVER_PROTOCOL, type TurnInput, type TurnPaths, turnPaths } from "../../protocol";

export const WRITER = new URL("./writer.ts", import.meta.url).pathname;
export const CLAIMER = new URL("./claimer.ts", import.meta.url).pathname;

/** A factory root on this machine with the real driver bundle built into it, for tests that run the driver's commands. */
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
    /** A fresh turn directory, optionally with its input.json. */
    turn(input = false): { turn: TurnId; paths: TurnPaths } {
      const turn = TurnId.parse(`turn_${process.pid}_${n++}`);
      const paths = turnPaths(root, turn);
      mkdirSync(paths.control, { recursive: true });
      if (input) {
        const fields: TurnInput = { protocol: DRIVER_PROTOCOL, turn_id: turn, input_id: turn, prompt: "p", resume: null, cwd: "/workspace/demo", model: null };
        writeFileSync(paths.input, JSON.stringify(fields));
      }
      return { turn, paths };
    },
    dispose: () => rmSync(root, { recursive: true, force: true }),
  };
}

export type DriverRoot = Awaited<ReturnType<typeof driverRoot>>;

/** Runs a driver command to its exit, like one exec. */
export async function runDriverCommand(root: DriverRoot, args: (string | number)[], env: Record<string, string> = {}) {
  const child = Bun.spawn(["node", root.bundle.driver, ...args.map(String)], { env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { stdout, stderr, exitCode };
}

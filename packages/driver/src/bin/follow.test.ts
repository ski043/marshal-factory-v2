import { parseLine } from "@factory/events";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { DRIVER_PROTOCOL, FOLLOW_EXIT, type TurnPaths } from "../protocol";
import { identify } from "./claim";
import { type DriverRoot, driverRoot, runDriverCommand, WRITER } from "./fixtures/root";

let root: DriverRoot;
beforeAll(async () => {
  root = await driverRoot();
});
afterAll(() => root.dispose());

const writer = (turn: string, lines: number, end: "finish" | "torn" | "die", intervalMs = 0, lingerMs = 0) =>
  Bun.spawn(["bun", WRITER, root.root, turn, String(lines), end, String(intervalMs), String(lingerMs)], { stdout: "ignore", stderr: "inherit" });

const follow = (turn: string, after: number, maxMs = 30_000) => runDriverCommand(root, ["follow", turn, "--after", after, "--max-ms", maxMs]);

const seqs = (stdout: string) =>
  stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => parseLine(line).seq);

async function until(predicate: () => boolean, ms = 10_000) {
  const end = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > end) throw new Error("timed out");
    await sleep(20);
  }
}
const lineCount = async (paths: TurnPaths) => (await Bun.file(paths.log).exists() ? (await Bun.file(paths.log).text()).split("\n").length - 1 : 0);

describe("follow", () => {
  test.each([0, 1, 59, 539])("after %p, cut at a random byte and resumed from the last printed seq, yields every later line once", async (after) => {
    const { turn } = root.turn();
    await writer(turn, 539, "finish").exited;
    const first = await follow(turn, after);
    expect(first.exitCode).toBe(FOLLOW_EXIT.finished);
    const cut = first.stdout.slice(0, Math.floor(Math.random() * first.stdout.length));
    const kept = cut.slice(0, cut.lastIndexOf("\n") + 1);
    const resumedFrom = kept === "" ? after : (seqs(kept).at(-1) ?? after);
    const rest = await follow(turn, resumedFrom);
    expect(rest.exitCode).toBe(FOLLOW_EXIT.finished);
    const all = [...seqs(kept), ...seqs(rest.stdout)];
    expect(all).toEqual(Array.from({ length: 540 - after }, (_, i) => after + 1 + i));
  });

  test("a writer killed mid-line: exactly the complete lines are printed, the torn tail is dropped, and the end is lost", async () => {
    const { turn } = root.turn();
    await writer(turn, 10, "torn").exited;
    const out = await follow(turn, 0, 5_000);
    expect(seqs(out.stdout)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(out.exitCode).toBe(FOLLOW_EXIT.lost);
  });

  test("a writer that dies with no terminal line is lost within 3 polls", async () => {
    const { turn, paths } = root.turn();
    const w = writer(turn, 5, "die", 300);
    await until(() => Bun.file(paths.owner).size > 0);
    const following = follow(turn, 0, 5_000);
    await w.exited;
    const diedAt = Date.now();
    const out = await following;
    expect(out.exitCode).toBe(FOLLOW_EXIT.lost);
    expect(seqs(out.stdout)).toEqual([1, 2, 3, 4, 5]);
    expect(Date.now() - diedAt).toBeLessThan(3 * 200 + 400);
  });

  test("an owner.json naming a live pid with other start ticks is dead: a recycled pid never keeps a turn alive", async () => {
    const { turn, paths } = root.turn(true);
    const self = identify(process.pid);
    if (!self) throw new Error("cannot identify the test process");
    writeFileSync(paths.owner, JSON.stringify({ pid: process.pid, start_ticks: self.start_ticks + 1, boot_id: self.boot_id, protocol: DRIVER_PROTOCOL, started_at: new Date().toISOString() }));
    writeFileSync(paths.log, "");
    expect((await follow(turn, 0, 2_000)).exitCode).toBe(FOLLOW_EXIT.lost);
    expect(JSON.parse((await runDriverCommand(root, ["start", turn])).stdout)).toEqual({ kind: "lost" });
  });

  test("the terminal line ends the follow at once, while its writer lives on", async () => {
    const { turn, paths } = root.turn();
    const w = writer(turn, 3, "finish", 0, 10_000);
    while ((await lineCount(paths)) < 4) await sleep(20);
    const at = Date.now();
    const out = await follow(turn, 0);
    expect(out.exitCode).toBe(FOLLOW_EXIT.finished);
    expect(seqs(out.stdout)).toEqual([1, 2, 3, 4]);
    expect(Date.now() - at).toBeLessThan(2_000);
    expect(w.exitCode).toBeNull();
    w.kill("SIGKILL");
  });

  test("reattaching after the terminal line reports finished with nothing printed", async () => {
    const { turn } = root.turn();
    await writer(turn, 2, "finish").exited;
    const out = await follow(turn, 3);
    expect(out).toMatchObject({ exitCode: FOLLOW_EXIT.finished, stdout: "" });
  });

  test("no owner: not_started, and the follower starts nothing", async () => {
    const { turn, paths } = root.turn(true);
    expect((await follow(turn, 0)).exitCode).toBe(FOLLOW_EXIT.notStarted);
    expect(await Bun.file(paths.owner).exists()).toBe(false);
  });

  test("--max-ms pauses a live turn, and a reattach from the printed seq continues exactly", async () => {
    const { turn, paths } = root.turn();
    const w = writer(turn, 12, "finish", 100);
    await until(() => Bun.file(paths.owner).size > 0);
    const first = await follow(turn, 0, 500);
    expect(first.exitCode).toBe(FOLLOW_EXIT.paused);
    const printed = seqs(first.stdout);
    expect(printed.length).toBeGreaterThan(0);
    const rest = await follow(turn, printed.at(-1) ?? 0);
    expect(rest.exitCode).toBe(FOLLOW_EXIT.finished);
    expect([...printed, ...seqs(rest.stdout)]).toEqual(Array.from({ length: 13 }, (_, i) => i + 1));
    await w.exited;
  });
});

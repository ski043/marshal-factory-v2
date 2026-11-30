import { describe, expect, test } from "bun:test";
import { lensReads } from "./reads";

function gate<T>() {
  let open!: (value: T) => void;
  const promise = new Promise<T>((resolve) => (open = resolve));
  return { promise, open };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("lensReads", () => {
  test("two identical reads share one exec, a third within 2 s gets the cached result, and a fifth concurrent read waits", async () => {
    let now = 0;
    const reads = lensReads({ now: () => now, cacheMs: 2_000, concurrent: 4 });
    let execs = 0;
    const first = gate<string>();
    const read = () => {
      execs++;
      return first.promise;
    };
    const a = reads.run("job#1:diff", read);
    const b = reads.run("job#1:diff", read);
    await tick();
    expect(execs).toBe(1);
    first.open("view");
    expect(await Promise.all([a, b])).toEqual(["view", "view"]);
    now = 1_999;
    expect(await reads.run("job#1:diff", () => Promise.resolve("fresh"))).toBe("view");
    now = 2_001;
    expect(await reads.run("job#1:diff", () => Promise.resolve("fresh"))).toBe("fresh");

    const gates = Array.from({ length: 5 }, () => gate<string>());
    const started: number[] = [];
    const runs = gates.map((g, i) =>
      reads.run(`job#1:file:${i}`, () => {
        started.push(i);
        return g.promise;
      }),
    );
    await tick();
    expect(started, "four at a time").toEqual([0, 1, 2, 3]);
    gates[1]!.open("one");
    await runs[1];
    await tick();
    expect(started, "the fifth starts when a slot frees").toEqual([0, 1, 2, 3, 4]);
    for (const g of gates) g.open("done");
    await Promise.all(runs);
  });

  test("a failed read is not cached and frees its slot", async () => {
    const reads = lensReads({ now: () => 0, cacheMs: 2_000, concurrent: 1 });
    await expect(reads.run("k", () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(await reads.run("k", () => Promise.resolve("ok"))).toBe("ok");
  });
});

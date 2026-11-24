import { describe, expect, test } from "bun:test";
import { checkHealth } from "./health";

const ok = () => Promise.resolve();
const fails = () => Promise.reject(new Error("connection refused"));
const hangs = () => new Promise<never>(() => {});

describe("checkHealth", () => {
  test("is 200 when every dependency answers", async () => {
    expect(await checkHealth({ db: ok, kv: ok })).toEqual({ status: 200, health: { db: "ok", kv: "ok" } });
  });

  test.each([
    ["db", { db: fails, kv: ok }, { db: "error", kv: "ok" }],
    ["kv", { db: ok, kv: fails }, { db: "ok", kv: "error" }],
  ] as const)("is 503 and names %s when its check throws", async (_, checks, health) => {
    expect(await checkHealth(checks)).toEqual({ status: 503, health });
  });

  test("is 503 when a check never answers", async () => {
    expect(await checkHealth({ db: ok, kv: hangs }, 10)).toEqual({ status: 503, health: { db: "ok", kv: "error" } });
  });
});

import { describe, expect, test } from "bun:test";
import { cachedHealth, checkHealth, type HealthReport } from "./health";

const ok = () => Promise.resolve();
const fails = () => Promise.reject(new Error("connection refused"));
const hangs = () => new Promise<never>(() => {});

describe("checkHealth", () => {
  test("is 200 when the database answers", async () => {
    expect(await checkHealth({ db: ok })).toEqual({ status: 200, health: { db: "ok" } });
  });

  test("is 503 when the database check throws", async () => {
    expect(await checkHealth({ db: fails })).toEqual({ status: 503, health: { db: "error" } });
  });

  test("is 503 when the database never answers", async () => {
    expect(await checkHealth({ db: hangs }, 10)).toEqual({ status: 503, health: { db: "error" } });
  });
});

describe("cachedHealth", () => {
  const OK: HealthReport = { status: 200, health: { db: "ok" } };

  test("answers every caller within the window from one probe, then probes again", async () => {
    let clock = 0;
    let probes = 0;
    const health = cachedHealth(
      async () => {
        probes++;
        return OK;
      },
      5_000,
      () => clock,
    );
    await Promise.all(Array.from({ length: 50 }, () => health()));
    clock = 4_999;
    await health();
    expect(probes).toBe(1);
    clock = 5_000;
    expect(await health()).toEqual(OK);
    expect(probes).toBe(2);
  });
});

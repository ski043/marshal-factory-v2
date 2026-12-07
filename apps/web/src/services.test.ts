import { afterEach, expect, test } from "bun:test";
import { createDatabase } from "@factory/db";
import { describeDb, freshDatabase, type StallProxy, stallProxy } from "@factory/testing";
import { checkHealth } from "./health";
import { gitHubFetch, pingDatabase } from "./services";

const viaProxy = (url: string, proxy: StallProxy) => {
  const routed = new URL(url);
  routed.host = `127.0.0.1:${proxy.port}`;
  return routed.toString();
};
const hostPort = (url: string) => ({ host: "127.0.0.1", port: Number(new URL(url).port) });

describeDb("a connection that stops answering without closing", () => {
  const cleanup: (() => Promise<unknown>)[] = [];
  afterEach(async () => {
    for (const step of cleanup.splice(0).reverse()) await step();
  });

  test("Postgres: health recovers on the next probe instead of holding the pool's only slot", async () => {
    const database = await freshDatabase();
    const proxy = await stallProxy(hostPort(database.url));
    const { pool, end } = createDatabase(viaProxy(database.url, proxy), 1);
    cleanup.push(database.drop, end, proxy.close);
    const probe = () => checkHealth({ db: () => pingDatabase(pool) });

    expect((await probe()).health.db).toBe("ok");
    proxy.stallOpenConnections();
    expect((await probe()).health.db).toBe("error");
    expect((await probe()).health.db).toBe("ok");
  }, 60_000);
});

test("the local GitHub seam stays off on Render, without local workflows, and for a non-loopback address", async () => {
  const seen: string[] = [];
  const recording = async (url: string) => {
    seen.push(url);
    return new Response(null, { status: 204 });
  };
  const local = { FACTORY_LOCAL_GITHUB_API_URL: "http://127.0.0.1:4555", RENDER_USE_LOCAL_DEV: "true" };
  const envs = [
    local,
    { ...local, RENDER: "true" },
    { ...local, RENDER_USE_LOCAL_DEV: undefined },
    { ...local, FACTORY_LOCAL_GITHUB_API_URL: "https://github.example.com" },
    { RENDER_USE_LOCAL_DEV: "true" },
  ];
  for (const env of envs) await gitHubFetch(env, recording)("https://api.github.com/app/installations?per_page=100", {});
  expect(seen).toEqual([
    "http://127.0.0.1:4555/app/installations?per_page=100",
    "https://api.github.com/app/installations?per_page=100",
    "https://api.github.com/app/installations?per_page=100",
    "https://api.github.com/app/installations?per_page=100",
    "https://api.github.com/app/installations?per_page=100",
  ]);
});

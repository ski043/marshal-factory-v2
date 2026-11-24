import { afterEach, expect, test } from "bun:test";
import { createDatabase } from "@factory/db";
import { describeDb, freshDatabase, redisServer, type StallProxy, stallProxy } from "@factory/testing";
import { checkHealth } from "./health";
import { createKeyValue, pingDatabase } from "./services";

const viaProxy = (url: string, proxy: StallProxy) => {
  const routed = new URL(url);
  routed.host = `127.0.0.1:${proxy.port}`;
  return routed.toString();
};
const hostPort = (url: string) => ({ host: "127.0.0.1", port: Number(new URL(url).port) });
const healthy = () => Promise.resolve();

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
    const probe = () => checkHealth({ db: () => pingDatabase(pool), kv: healthy });

    expect((await probe()).health.db).toBe("ok");
    proxy.stallOpenConnections();
    expect((await probe()).health.db).toBe("error");
    expect((await probe()).health.db).toBe("ok");
  }, 60_000);

  test("Key Value: health recovers within two probes instead of reusing the silent socket", async () => {
    const url = await redisServer();
    const proxy = await stallProxy(hostPort(url));
    const client = createKeyValue(viaProxy(url, proxy));
    cleanup.push(async () => client.disconnect(), proxy.close);
    const probe = () => checkHealth({ db: healthy, kv: () => client.ping() });

    expect((await probe()).health.kv).toBe("ok");
    proxy.stallOpenConnections();
    const afterStall = [(await probe()).health.kv, (await probe()).health.kv];
    expect(afterStall).toContain("ok");
  }, 60_000);
});

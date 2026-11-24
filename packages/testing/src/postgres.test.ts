import { afterAll, beforeAll, expect, test } from "bun:test";
import pg from "pg";
import { describeDb, freshDatabase, postgresServer, type TestDatabase } from "./postgres";

const query = async (url: string, text: string) => {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return (await client.query(text)).rows;
  } finally {
    await client.end();
  }
};

describeDb("test Postgres", () => {
  let a: TestDatabase;
  let b: TestDatabase;
  beforeAll(async () => {
    a = await freshDatabase({ setup: (url) => query(url, "create table marker (n int)").then(() => {}) });
    b = await freshDatabase();
  });
  afterAll(async () => {
    await a?.drop();
    await b?.drop();
  });

  test("is Postgres 17", async () => {
    const [row] = await query(await postgresServer(), "show server_version");
    expect(String(row?.server_version)).toMatch(/^17\./);
  });

  test("gives each caller its own database, prepared by setup", async () => {
    expect(a.url).not.toBe(b.url);
    expect(await query(a.url, "select to_regclass('marker') is not null as present")).toEqual([{ present: true }]);
    expect(await query(b.url, "select to_regclass('marker') is not null as present")).toEqual([{ present: false }]);
  });

  test("drop removes the database", async () => {
    const c = await freshDatabase();
    const name = new URL(c.url).pathname.slice(1);
    await c.drop();
    expect(await query(await postgresServer(), `select count(*)::int as n from pg_database where datname = '${name}'`)).toEqual([{ n: 0 }]);
  });
});

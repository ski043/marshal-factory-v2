import { describe } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import pg from "pg";

const IMAGE = "postgres:17";
const READY_TIMEOUT_MS = 60_000;

/** Only an explicit SKIP_DB_TESTS=1 skips Postgres tests; a missing database otherwise fails them. */
export const SKIP_DB_TESTS = process.env.SKIP_DB_TESTS === "1";
export const describeDb = SKIP_DB_TESTS ? describe.skip : describe;

const UNAVAILABLE = `Postgres tests need TEST_DATABASE_URL or a running Docker with the ${IMAGE} image. Set SKIP_DB_TESTS=1 to skip them.`;

let server: Promise<string> | undefined;

/** The admin URL of the server tests create their databases on: TEST_DATABASE_URL, or one throwaway container per test process. */
export function postgresServer(): Promise<string> {
  server ??= process.env.TEST_DATABASE_URL ? Promise.resolve(process.env.TEST_DATABASE_URL) : startContainer();
  return server;
}

function docker(...args: string[]) {
  const result = spawnSync("docker", args, { encoding: "utf8" });
  if (result.error || result.status !== 0) throw new Error(`${UNAVAILABLE}\ndocker ${args.join(" ")}: ${result.error?.message ?? result.stderr.trim()}`);
  return result.stdout.trim();
}

async function startContainer(): Promise<string> {
  const password = randomUUID();
  // Docker picks a free host port, so parallel test processes never race for one.
  const id = docker("run", "-d", "--rm", "--label", "software-factory-test=1", "-e", `POSTGRES_PASSWORD=${password}`, "-p", "127.0.0.1::5432", IMAGE);
  // bun test emits no exit event, so a detached reaper removes the container once this process is gone, even after a crash.
  spawn("sh", ["-c", `while kill -0 ${process.pid} 2>/dev/null; do sleep 1; done; docker rm -f -v ${id}`], { detached: true, stdio: "ignore" }).unref();
  const port = docker("port", id, "5432/tcp").split("\n")[0]?.split(":").at(-1);
  const url = `postgres://postgres:${password}@127.0.0.1:${port}/postgres`;
  await untilReady(url);
  return url;
}

async function untilReady(url: string) {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  for (;;) {
    const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 1_000 });
    try {
      await client.connect();
      await client.query("select 1");
      return;
    } catch (error) {
      if (Date.now() > deadline) throw new Error(`${IMAGE} did not accept connections within ${READY_TIMEOUT_MS / 1000} s: ${String(error)}`);
      await new Promise((resolve) => setTimeout(resolve, 200));
    } finally {
      await client.end().catch(() => {});
    }
  }
}

export interface TestDatabase {
  url: string;
  drop(): Promise<void>;
}

/** A new, empty database on the test server, prepared by `setup` (for example, migrations). */
export async function freshDatabase({ setup }: { setup?: (url: string) => Promise<void> } = {}): Promise<TestDatabase> {
  const adminUrl = await postgresServer();
  const name = `sf_test_${randomUUID().replaceAll("-", "")}`;
  const admin = async (statement: string) => {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      await client.query(statement);
    } finally {
      await client.end();
    }
  };
  await admin(`create database ${name}`);
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  const database = { url: url.toString(), drop: () => admin(`drop database ${name} with (force)`) };
  try {
    await setup?.(database.url);
  } catch (error) {
    await database.drop();
    throw error;
  }
  return database;
}

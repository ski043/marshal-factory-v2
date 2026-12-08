import { beforeAll, describe } from "bun:test";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import pg from "pg";

const IMAGE = "postgres:17";
const READY_TIMEOUT_MS = 60_000;
/** Starting the server: a docker run, then until it accepts connections. */
const START_BUDGET_MS = 120_000;

/** Only an explicit SKIP_DB_TESTS=1 skips Postgres tests; a missing database otherwise fails them. */
export const SKIP_DB_TESTS = process.env.SKIP_DB_TESTS === "1";
/**
 * A Postgres suite. Its first hook waits for the shared server under START_BUDGET_MS, so starting the container is never
 * charged to a test's own hook, which bun gives 5 s.
 */
export function describeDb(label: string, suite: () => void): void {
  if (SKIP_DB_TESTS) return describe.skip(label, suite);
  describe(label, () => {
    beforeAll(async () => void (await postgresServer()), START_BUDGET_MS);
    suite();
  });
}

const UNAVAILABLE = `Postgres tests need TEST_DATABASE_URL or a running Docker with the ${IMAGE} image. Set SKIP_DB_TESTS=1 to skip them.`;

let server: Promise<string> | undefined;

/**
 * The admin URL of the server tests create their databases on: TEST_DATABASE_URL, or one throwaway container per test
 * process, started on first use. A failed start is not kept, so the next suite tries again.
 */
export function postgresServer(): Promise<string> {
  server ??= (process.env.TEST_DATABASE_URL ? Promise.resolve(process.env.TEST_DATABASE_URL) : startContainer()).catch((error: unknown) => {
    server = undefined;
    throw error;
  });
  return server;
}

const run = promisify(execFile);

async function docker(...args: string[]): Promise<string> {
  try {
    return (await run("docker", args, { encoding: "utf8" })).stdout.trim();
  } catch (error) {
    const detail = error instanceof Error ? ((error as Error & { stderr?: string }).stderr?.trim() || error.message) : String(error);
    throw new Error(`${UNAVAILABLE}\ndocker ${args.join(" ")}: ${detail}`);
  }
}

async function startContainer(): Promise<string> {
  const password = randomUUID();
  // Docker picks a free host port, so parallel test processes never race for one.
  const id = await docker("run", "-d", "--rm", "--label", "software-factory-test=1", "-e", `POSTGRES_PASSWORD=${password}`, "-p", "127.0.0.1::5432", IMAGE);
  // bun test emits no exit event, so a detached reaper removes the container once this process is gone, even after a crash.
  spawn("sh", ["-c", `while kill -0 ${process.pid} 2>/dev/null; do sleep 1; done; docker rm -f -v ${id}`], { detached: true, stdio: "ignore" }).unref();
  const port = (await docker("port", id, "5432/tcp")).split("\n")[0]?.split(":").at(-1);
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

/** Resolves once a statement on the database at `url` waits on a lock, so a test can order a commit after it. */
export async function untilWaitingOnLock(url: string): Promise<void> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    for (let tries = 0; tries < 500; tries++) {
      const { rows } = await client.query("select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'");
      if (rows.length > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("no statement waited on a lock within 5 s");
  } finally {
    await client.end();
  }
}

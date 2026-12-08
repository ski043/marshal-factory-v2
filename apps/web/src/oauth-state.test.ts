import { createDatabase, type Database } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { acceptState, consumeStateNonce, issueState, issueStateNonce, signState, stateNonce } from "./oauth-state";

const secret = "better-auth-secret-for-tests-0123456789";
const now = 1_800_000_000_000;
const context = "github-app-manifest";

test("a state is valid only for the session and the flow that issued it, unaltered and within the hour", () => {
  const state = signState(secret, context, "session-a", now, "nonce-1");

  expect(stateNonce(secret, context, "session-a", state, now + 59 * 60_000)).toBe("nonce-1");
  expect(stateNonce(secret, context, "session-b", state, now)).toBeNull();
  expect(stateNonce(secret, "link:slack", "session-a", state, now), "another flow").toBeNull();
  expect(stateNonce(secret, context, "session-a", state, now + 61 * 60_000)).toBeNull();
  expect(stateNonce("another-secret-0123456789-0123456789", context, "session-a", state, now)).toBeNull();
  expect(stateNonce(secret, context, "session-a", state.replace(/.$/, (c) => (c === "A" ? "B" : "A")), now)).toBeNull();
  expect(stateNonce(secret, context, "session-a", state.replace("nonce-1", "nonce-2"), now)).toBeNull();
  expect(stateNonce(secret, context, "session-a", `${now + 3_600_000 * 24}.${state.split(".").slice(1).join(".")}`, now)).toBeNull();
  expect(stateNonce(secret, context, "session-a", null, now)).toBeNull();
});

describeDb("the state nonce", () => {
  let database: TestDatabase;
  let pg: Database;
  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 4);
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  test("is consumed by the first callback only, even when two arrive at once", async () => {
    const nonce = await issueStateNonce(pg.db, context, now);
    const results = await Promise.all([consumeStateNonce(pg.db, context, nonce, now), consumeStateNonce(pg.db, context, nonce, now)]);
    expect(results.sort()).toEqual([false, true]);
    expect(await consumeStateNonce(pg.db, context, nonce, now)).toBe(false);
  });

  test("is refused once its hour is over, in another flow, or when it was never issued", async () => {
    const nonce = await issueStateNonce(pg.db, context, now);
    expect(await consumeStateNonce(pg.db, "link:slack", nonce, now)).toBe(false);
    expect(await consumeStateNonce(pg.db, context, nonce, now + 61 * 60_000)).toBe(false);
    expect(await consumeStateNonce(pg.db, context, "never-issued", now)).toBe(false);
  });

  test("an issued state is accepted once, by its own session", async () => {
    const state = await issueState(pg.db, secret, "link:linear", "session-a", now);
    expect(await acceptState(pg.db, secret, "link:linear", "session-b", state, now)).toBe(false);
    expect(await acceptState(pg.db, secret, "link:linear", "session-a", state, now)).toBe(true);
    expect(await acceptState(pg.db, secret, "link:linear", "session-a", state, now)).toBe(false);
  });
});

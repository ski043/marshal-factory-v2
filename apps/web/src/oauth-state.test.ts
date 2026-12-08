import { createDatabase, type Database, schema } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { like } from "drizzle-orm";
import { MANIFEST_STATE_FLOW } from "./github-app";
import { LINK_STATE_TTL_MS } from "./identity-links/link-flow";
import { acceptState, consumeStateNonce, issueState, issueStateNonce, signState, stateNonce, type StateFlow } from "./oauth-state";

const secret = "better-auth-secret-for-tests-0123456789";
const now = 1_800_000_000_000;
const manifest = MANIFEST_STATE_FLOW;
const linkSlack: StateFlow = { context: "link:slack", ttlMs: LINK_STATE_TTL_MS };

test("a state is valid only for the session and the flow that issued it, unaltered and within the flow's lifetime", () => {
  const state = signState(secret, manifest, "session-a", now, "nonce-1");

  expect(stateNonce(secret, manifest, "session-a", state, now + 59 * 60_000)).toBe("nonce-1");
  expect(stateNonce(secret, manifest, "session-b", state, now)).toBeNull();
  expect(stateNonce(secret, { ...linkSlack, ttlMs: manifest.ttlMs }, "session-a", state, now), "another flow").toBeNull();
  expect(stateNonce(secret, manifest, "session-a", state, now + 61 * 60_000)).toBeNull();
  expect(stateNonce("another-secret-0123456789-0123456789", manifest, "session-a", state, now)).toBeNull();
  expect(stateNonce(secret, manifest, "session-a", state.replace(/.$/, (c) => (c === "A" ? "B" : "A")), now)).toBeNull();
  expect(stateNonce(secret, manifest, "session-a", state.replace("nonce-1", "nonce-2"), now)).toBeNull();
  expect(stateNonce(secret, manifest, "session-a", `${now + 3_600_000 * 24}.${state.split(".").slice(1).join(".")}`, now)).toBeNull();
  expect(stateNonce(secret, manifest, "session-a", null, now)).toBeNull();
});

test("a link state lives ten minutes", () => {
  const state = signState(secret, linkSlack, "session-a", now, "nonce-1");
  expect(stateNonce(secret, linkSlack, "session-a", state, now + 9 * 60_000)).toBe("nonce-1");
  expect(stateNonce(secret, linkSlack, "session-a", state, now + 11 * 60_000)).toBeNull();
});

test.each(["+", "0", "00", " ", "1e3"])("an expiry with %p in front of or instead of its canonical digits is refused", (prefix) => {
  const state = signState(secret, manifest, "session-a", now, "nonce-1");
  const [expires, ...rest] = state.split(".");
  const altered = prefix === "1e3" ? `${Number(expires) / 1000}e3` : `${prefix}${expires}`;
  expect(Number(altered), "the same number").toBe(Number(expires));
  expect(stateNonce(secret, manifest, "session-a", [altered, ...rest].join("."), now)).toBeNull();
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
    const nonce = await issueStateNonce(pg.db, manifest, now);
    const results = await Promise.all([consumeStateNonce(pg.db, manifest, nonce, now), consumeStateNonce(pg.db, manifest, nonce, now)]);
    expect(results.sort()).toEqual([false, true]);
    expect(await consumeStateNonce(pg.db, manifest, nonce, now)).toBe(false);
  });

  test("is refused once it expires, in another flow, or when it was never issued", async () => {
    const nonce = await issueStateNonce(pg.db, manifest, now);
    expect(await consumeStateNonce(pg.db, linkSlack, nonce, now)).toBe(false);
    expect(await consumeStateNonce(pg.db, manifest, nonce, now + 61 * 60_000)).toBe(false);
    expect(await consumeStateNonce(pg.db, manifest, "never-issued", now)).toBe(false);
  });

  test("a consume sweeps the flow's expired nonces and leaves live ones and other flows' alone", async () => {
    const flow: StateFlow = { context: "link:sweep", ttlMs: LINK_STATE_TTL_MS };
    const other: StateFlow = { context: "link:sweep-other", ttlMs: LINK_STATE_TTL_MS };
    await issueStateNonce(pg.db, flow, now);
    const otherFlows = await issueStateNonce(pg.db, other, now);
    const later = now + LINK_STATE_TTL_MS + 1;
    const live = await issueStateNonce(pg.db, flow, later);
    const identifiers = async () => (await pg.db.select({ id: schema.verifications.identifier }).from(schema.verifications).where(like(schema.verifications.identifier, "link:sweep%"))).map((r) => r.id).sort();
    expect(await identifiers()).toHaveLength(3);

    expect(await consumeStateNonce(pg.db, flow, "never-issued", later)).toBe(false);
    expect(await identifiers()).toEqual([`link:sweep-other:${otherFlows}`, `link:sweep:${live}`].sort());
    expect(await consumeStateNonce(pg.db, flow, live, later)).toBe(true);
  });

  test("an issued state is accepted once, by its own session", async () => {
    const linkLinear: StateFlow = { context: "link:linear", ttlMs: LINK_STATE_TTL_MS };
    const state = await issueState(pg.db, secret, linkLinear, "session-a", now);
    expect(await acceptState(pg.db, secret, linkLinear, "session-b", state, now)).toBe(false);
    expect(await acceptState(pg.db, secret, linkLinear, "session-a", state, now)).toBe(true);
    expect(await acceptState(pg.db, secret, linkLinear, "session-a", state, now)).toBe(false);
  });
});

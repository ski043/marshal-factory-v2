import { actorOf, LOGIN_TIMINGS, isLiveLogin } from "@factory/core";
import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { approveLogin, cancelLogin, deleteConnection, getLogin, listConnections, markLoginWaiting, openLogin, saveConnection, unsealConnection } from "./connections";
import { migrate } from "./migrate";
import { createDatabase, type Database } from "./pool";
import { connectionLogins, connections } from "./schema";
import { sealingKeysFrom, unseal } from "./sealed";

const keys = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: randomBytes(32).toString("base64") });
const owner = actorOf("owner-1");
const CODEX_KEY = "sk-test-p4-codexkey000000004f2a";
const CLAUDE_TOKEN = `sk-ant-oat01-${"T3st_".repeat(16)}9c0d`;
const AUTH_FILE = JSON.stringify({ tokens: { refresh_token: "rt-test-0000000000000000000000" } });

describeDb("connections on Postgres", () => {
  let database: TestDatabase;
  let pg: Database;
  const secretOf = async (provider: "codex" | "grok") => (await pg.db.select().from(connections)).find((row) => row.provider === provider)?.secret;

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 2);
  });
  afterEach(async () => {
    await pg.db.delete(connections);
    await pg.db.delete(connectionLogins);
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  test("a saved key is sealed under connections.secret:<provider>, and the Grok purpose cannot open a Codex ciphertext", async () => {
    const saved = await saveConnection(pg.db, keys, "codex", { method: "api_key", apiKey: CODEX_KEY }, owner);

    expect(saved).toMatchObject({ provider: "codex", method: "api_key", hint: "key ending 4f2a" });
    const sealed = await secretOf("codex");
    expect(sealed).not.toContain(CODEX_KEY);
    expect(JSON.parse(unseal(keys, "connections.secret:codex", sealed!))).toEqual({ api_key: CODEX_KEY });
    expect(() => unseal(keys, "connections.secret:grok", sealed!)).toThrow();

    await saveConnection(pg.db, keys, "grok", { method: "api_key", apiKey: "xai-test-p4-grokkey0000" }, owner);
    await pg.db.update(connections).set({ secret: sealed! });
    await expect(unsealConnection(pg.db, keys, "grok")).rejects.toThrow();
    expect((await unsealConnection(pg.db, keys, "codex"))?.secret).toEqual({ method: "api_key", apiKey: CODEX_KEY });
  });

  test("saving a subscription replaces the API key", async () => {
    await saveConnection(pg.db, keys, "codex", { method: "api_key", apiKey: CODEX_KEY }, owner);
    await saveConnection(pg.db, keys, "codex", { method: "subscription", authFile: AUTH_FILE, signedInAt: new Date("2026-11-30T12:00:00Z") }, owner);

    const rows = await pg.db.select().from(connections);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ provider: "codex", method: "subscription", hint: "signed in 2026-11-30", updatedBy: owner });
    expect((await unsealConnection(pg.db, keys, "codex"))?.secret).toEqual({ method: "subscription", authFile: AUTH_FILE });
  });

  test("a Claude setup token is sealed under connections.secret:claude, opens back whole, and a key saved later replaces it", async () => {
    const saved = await saveConnection(pg.db, keys, "claude", { method: "subscription", oauthToken: CLAUDE_TOKEN }, owner);
    expect(saved).toMatchObject({ provider: "claude", method: "subscription", hint: `token ending ${CLAUDE_TOKEN.slice(-4)}` });
    const sealed = (await pg.db.select().from(connections))[0]?.secret;
    expect(sealed).not.toContain(CLAUDE_TOKEN);
    expect(JSON.parse(unseal(keys, "connections.secret:claude", sealed!))).toEqual({ oauth_token: CLAUDE_TOKEN });
    expect((await unsealConnection(pg.db, keys, "claude"))?.secret).toEqual({ method: "subscription", oauthToken: CLAUDE_TOKEN });

    await saveConnection(pg.db, keys, "claude", { method: "api_key", apiKey: "sk-ant-api03-test-0000000000007a1c" }, owner);
    expect((await unsealConnection(pg.db, keys, "claude"))?.secret).toEqual({ method: "api_key", apiKey: "sk-ant-api03-test-0000000000007a1c" });
    expect(await pg.db.select({ provider: connections.provider }).from(connections)).toEqual([{ provider: "claude" }]);
  });

  test("listConnections returns no secret field, a Claude token included", async () => {
    await saveConnection(pg.db, keys, "claude", { method: "subscription", oauthToken: CLAUDE_TOKEN }, owner);
    await saveConnection(pg.db, keys, "grok", { method: "api_key", apiKey: "xai-test-p4-grokkey9876" }, owner);
    await saveConnection(pg.db, keys, "codex", { method: "api_key", apiKey: CODEX_KEY }, owner);

    const listed = await listConnections(pg.db);
    expect(listed.map((row) => Object.keys(row).sort())).toEqual([
      ["hint", "method", "provider", "updatedAt"],
      ["hint", "method", "provider", "updatedAt"],
      ["hint", "method", "provider", "updatedAt"],
    ]);
    expect(listed.map((row) => [row.provider, row.hint])).toEqual([
      ["claude", `token ending ${CLAUDE_TOKEN.slice(-4)}`],
      ["codex", "key ending 4f2a"],
      ["grok", "key ending 9876"],
    ]);
    expect(JSON.stringify(listed)).not.toContain("sk-test-p4");
    expect(JSON.stringify(listed)).not.toContain(CLAUDE_TOKEN.slice(0, -4));
  });

  test("delete removes the provider's row and reports whether there was one", async () => {
    await saveConnection(pg.db, keys, "codex", { method: "api_key", apiKey: CODEX_KEY }, owner);
    expect(await deleteConnection(pg.db, "codex")).toBe(true);
    expect(await deleteConnection(pg.db, "codex")).toBe(false);
    expect(await unsealConnection(pg.db, keys, "codex")).toBeNull();
  });

  test("a login cancelled before its approval lands saves nothing and stays cancelled", async () => {
    const { login } = await openLogin(pg.db, "grok", randomUUID(), new Date());
    expect(await cancelLogin(pg.db, login.id)).toBe(true);
    expect(await approveLogin(pg.db, keys, login.id, AUTH_FILE, owner, new Date())).toBeNull();
    expect(await listConnections(pg.db)).toEqual([]);
    expect(await getLogin(pg.db, login.id)).toMatchObject({ state: "cancelled" });
  });

  test("a press after a waiting login's link deadline closes it as expired and opens a new one", async () => {
    const start = new Date();
    const { login } = await openLogin(pg.db, "codex", randomUUID(), start);
    const expiresAt = new Date(start.getTime() + 15 * 60_000);
    expect(await markLoginWaiting(pg.db, login.id, { url: "https://auth.openai.com/codex/device", userCode: "BRQI-SC2DB", expiresAt })).toBe(true);

    const early = await openLogin(pg.db, "codex", randomUUID(), new Date(expiresAt.getTime() + LOGIN_TIMINGS.exitGraceMs - 1));
    expect(early, "inside the grace the workflow may still approve").toMatchObject({ created: false, login: { id: login.id } });

    const late = await openLogin(pg.db, "codex", randomUUID(), new Date(expiresAt.getTime() + LOGIN_TIMINGS.exitGraceMs));
    expect(late.created).toBe(true);
    expect(await getLogin(pg.db, login.id)).toMatchObject({ state: "expired", error: "The sign-in link expired." });
  });

  test("a press after a starting login's start window closes it as failed and opens a new one, and the card reads it the same way", async () => {
    const start = new Date();
    const { login } = await openLogin(pg.db, "grok", randomUUID(), start);
    const early = await openLogin(pg.db, "grok", randomUUID(), new Date(start.getTime() + LOGIN_TIMINGS.startingMs - 1));
    expect(early).toMatchObject({ created: false, login: { id: login.id } });
    expect(isLiveLogin(login, new Date(start.getTime() + LOGIN_TIMINGS.startingMs - 1))).toBe(true);

    const late = await openLogin(pg.db, "grok", randomUUID(), new Date(start.getTime() + LOGIN_TIMINGS.startingMs));
    expect(late.created).toBe(true);
    expect(isLiveLogin(login, new Date(start.getTime() + LOGIN_TIMINGS.startingMs))).toBe(false);
    expect(await getLogin(pg.db, login.id)).toMatchObject({ state: "failed" });
  });

  test("db:reseal re-seals a connection under the new key", async () => {
    const OLD = randomBytes(32).toString("base64");
    const NEW = randomBytes(32).toString("base64");
    await saveConnection(pg.db, sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: OLD }), "codex", { method: "api_key", apiKey: CODEX_KEY }, owner);
    const newOnly = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: NEW });
    await expect(unsealConnection(pg.db, newOnly, "codex")).rejects.toThrow();

    const cli = Bun.spawnSync(["bun", `${import.meta.dir}/cli.ts`, "reseal"], {
      env: { PATH: process.env.PATH, DATABASE_URL: database.url, FACTORY_ENCRYPTION_KEY: NEW, FACTORY_ENCRYPTION_KEY_PREVIOUS: OLD },
    });
    expect(cli.exitCode, cli.stderr.toString()).toBe(0);
    expect(cli.stdout.toString()).toContain('connections.secret: {"codex":"resealed"}');

    expect(await secretOf("codex")).toStartWith(`v2.${newOnly.current.id}.`);
    expect((await unsealConnection(pg.db, newOnly, "codex"))?.secret).toEqual({ method: "api_key", apiKey: CODEX_KEY });
  });
});

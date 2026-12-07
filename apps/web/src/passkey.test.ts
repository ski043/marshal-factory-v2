import { migrate } from "@factory/db/migrate";
import { createDatabase, type Database, inviteMember, removeMember, schema } from "@factory/db";
import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { actorOf } from "@factory/core";
import { eq } from "drizzle-orm";
import { type Auth, type AuthConfig, createAuth, HTTP_AUTH_ROUTES, PASSKEY_SIGN_IN_LIMIT } from "./auth";
import { softwareAuthenticator } from "./test-authenticator";
import { HUBOT, OCTOCAT, signIn } from "./test-sign-in";

const BASE = "http://factory.test";
const CONFIG: AuthConfig = {
  secret: "test-secret-at-least-thirty-two-characters",
  baseURL: BASE,
  github: { clientId: "dummy-client-id", clientSecret: "dummy-client-secret" },
  ownerLogin: "octocat",
  ownerId: undefined,
};

/** Better Auth's rate limit counts per client IP in a module-wide store, so each test process signs in from its own address. */
const CLIENT_IP = `10.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}.1`;

const cookiesOf = (response: Response) => response.headers.getSetCookie().map((cookie) => cookie.split(";")[0] ?? "");
const joined = (...cookies: (string | string[])[]) => cookies.flat().filter(Boolean).join("; ");

type Authenticator = ReturnType<typeof softwareAuthenticator>;

async function ceremony(auth: Auth, kind: "register" | "authenticate", authenticator: Authenticator, cookie = "", name?: string) {
  const query = name ? `?name=${encodeURIComponent(name)}` : "";
  const options = await auth.handler(new Request(`${BASE}/api/auth/passkey/generate-${kind}-options${query}`, { headers: { cookie, "x-forwarded-for": CLIENT_IP } }));
  if (options.status !== 200) return options;
  const { challenge } = (await options.json()) as { challenge: string };
  const response = kind === "register" ? authenticator.create(challenge) : authenticator.get(challenge);
  const verify = kind === "register" ? "verify-registration" : "verify-authentication";
  return auth.handler(
    new Request(`${BASE}/api/auth/passkey/${verify}`, {
      method: "POST",
      headers: { cookie: joined(cookie, cookiesOf(options)), origin: BASE, "content-type": "application/json", "x-forwarded-for": CLIENT_IP },
      body: JSON.stringify({ response, ...(name ? { name } : {}) }),
    }),
  );
}

describe("the passkey routes Better Auth serves over HTTP", () => {
  test("are the GitHub callback and the four passkey ceremony routes", () => {
    expect([...HTTP_AUTH_ROUTES].sort()).toEqual(
      [
        "/api/auth/callback/github",
        "/api/auth/passkey/generate-authenticate-options",
        "/api/auth/passkey/generate-register-options",
        "/api/auth/passkey/verify-authentication",
        "/api/auth/passkey/verify-registration",
      ].sort(),
    );
  });
});

describeDb("passkeys", () => {
  let database: TestDatabase;
  let pg: Database;
  const passkeyRows = () => pg.db.select({ userId: schema.passkeys.userId, name: schema.passkeys.name }).from(schema.passkeys);
  const sessionCount = async () => (await pg.db.select().from(schema.sessions)).length;

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 2);
  });
  afterEach(async () => {
    await pg.db.delete(schema.users);
    await pg.db.delete(schema.ownerBinding);
    await pg.db.delete(schema.members);
    await pg.db.delete(schema.events);
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  test.each(["list-user-passkeys", "delete-passkey", "update-passkey"])("the %s endpoint is not served over HTTP, even to a signed-in owner", async (endpoint) => {
    const auth = createAuth(CONFIG, pg.db);
    const { cookie } = await signIn(auth, OCTOCAT);
    const response = await auth.handler(new Request(`${BASE}/api/auth/passkey/${endpoint}`, { method: "POST", headers: { cookie, origin: BASE } }));
    expect(response.status).toBe(404);
  });

  test("registering a passkey needs a session, and a signed-out request stores nothing", async () => {
    const auth = createAuth(CONFIG, pg.db);
    const options = await auth.handler(new Request(`${BASE}/api/auth/passkey/generate-register-options`));
    expect(options.status).toBe(401);
    const verify = await auth.handler(
      new Request(`${BASE}/api/auth/passkey/verify-registration`, {
        method: "POST",
        headers: { origin: BASE, "content-type": "application/json" },
        body: JSON.stringify({ response: softwareAuthenticator(BASE).create("unasked") }),
      }),
    );
    expect(verify.status).toBe(401);
    expect(await passkeyRows()).toEqual([]);
  });

  test("the owner registers a passkey and later signs in with it to an owner session", async () => {
    const auth = createAuth(CONFIG, pg.db);
    const { cookie } = await signIn(auth, OCTOCAT);
    const authenticator = softwareAuthenticator(BASE);
    const registered = await ceremony(auth, "register", authenticator, cookie, "Laptop");
    expect(registered.status).toBe(200);
    const [user] = await pg.db.select({ id: schema.users.id }).from(schema.users);
    expect(await passkeyRows()).toEqual([{ userId: user!.id, name: "Laptop" }]);

    const signedIn = await ceremony(auth, "authenticate", authenticator);
    expect(signedIn.status).toBe(200);
    expect(await auth.admit(new Headers({ cookie: joined(cookiesOf(signedIn)) }))).toMatchObject({ kind: "admitted", principal: { login: "octocat", role: "owner" } });
  });

  test("a passkey whose GitHub account is no longer admitted gets no session, and the refusal names why", async () => {
    const before = createAuth(CONFIG, pg.db);
    const { cookie } = await signIn(before, OCTOCAT);
    const authenticator = softwareAuthenticator(BASE);
    expect((await ceremony(before, "register", authenticator, cookie)).status).toBe(200);

    const after = createAuth({ ...CONFIG, ownerLogin: "hubot" }, pg.db);
    const refused = await ceremony(after, "authenticate", authenticator);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: "not_invited" });
    expect(refused.headers.getSetCookie().some((c) => c.includes("session_token=") && !c.includes("Max-Age=0"))).toBe(false);
    expect(await sessionCount()).toBe(0);
  });

  test("a passkey that proves presence but not the user is refused, at registration and at sign-in", async () => {
    const auth = createAuth(CONFIG, pg.db);
    const { cookie } = await signIn(auth, OCTOCAT);
    const touchOnly = softwareAuthenticator(BASE);
    touchOnly.verifies = false;
    expect((await ceremony(auth, "register", touchOnly, cookie)).status).toBe(400);
    expect(await passkeyRows()).toEqual([]);

    const authenticator = softwareAuthenticator(BASE);
    expect((await ceremony(auth, "register", authenticator, cookie)).status).toBe(200);
    const sessionsBefore = await sessionCount();
    authenticator.verifies = false;
    const refused = await ceremony(auth, "authenticate", authenticator);
    expect(refused.status).toBe(400);
    expect(await sessionCount()).toBe(sessionsBefore);
  });

  test("adding a passkey on a session older than a day is refused SESSION_NOT_FRESH", async () => {
    const auth = createAuth(CONFIG, pg.db);
    const { cookie } = await signIn(auth, OCTOCAT);
    await pg.db.update(schema.sessions).set({ createdAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000) });
    const options = await auth.handler(new Request(`${BASE}/api/auth/passkey/generate-register-options`, { headers: { cookie } }));
    expect(options.status).toBe(403);
    expect(await options.json()).toMatchObject({ code: "SESSION_NOT_FRESH" });
  });

  test.each(["generate-authenticate-options", "verify-authentication"])("the unauthenticated %s route answers 429 past its limit", async (route) => {
    const auth = createAuth(CONFIG, pg.db);
    const from = `10.250.${route.length}.${Math.floor(Math.random() * 250)}`;
    const headers = { "x-forwarded-for": from, origin: BASE, "content-type": "application/json" };
    const init: RequestInit = route.startsWith("verify") ? { method: "POST", headers, body: "{}" } : { headers };
    const call = () => auth.handler(new Request(`${BASE}/api/auth/passkey/${route}`, init));
    const statuses: number[] = [];
    for (let n = 0; n <= PASSKEY_SIGN_IN_LIMIT.max; n++) statuses.push((await call()).status);
    expect(statuses.slice(0, -1).includes(429)).toBe(false);
    expect(statuses.at(-1)).toBe(429);
    const elsewhere = await auth.handler(new Request(`${BASE}/api/auth/passkey/generate-authenticate-options`, { headers: { "x-forwarded-for": "10.251.0.1" } }));
    expect(elsewhere.status, "another client keeps its own count").not.toBe(429);
  });

  test("a member who joined through an invite signs in with a passkey as a member, and gets no session once removed", async () => {
    const auth = createAuth(CONFIG, pg.db);
    const invited = await inviteMember(pg.db, { login: "hubot", by: actorOf("owner"), requestId: crypto.randomUUID(), ownerLogin: CONFIG.ownerLogin, now: new Date() });
    if (invited.kind !== "invited") throw new Error(`invite was ${invited.kind}`);
    const { cookie } = await signIn(auth, HUBOT, BASE, invited.token);
    const authenticator = softwareAuthenticator(BASE);
    expect((await ceremony(auth, "register", authenticator, cookie)).status).toBe(200);

    const signedIn = await ceremony(auth, "authenticate", authenticator);
    expect(signedIn.status).toBe(200);
    expect(await auth.admit(new Headers({ cookie: joined(cookiesOf(signedIn)) }))).toMatchObject({ kind: "admitted", principal: { login: "hubot", role: "member" } });

    await removeMember(pg.db, { login: "hubot", by: actorOf("owner"), requestId: crypto.randomUUID(), now: new Date() });
    expect(await passkeyRows(), "removal deletes the member's passkeys").toEqual([]);
    const refused = await ceremony(auth, "authenticate", authenticator);
    expect(refused.status).not.toBe(200);
    expect(refused.headers.getSetCookie().some((c) => c.includes("session_token=") && !c.includes("Max-Age=0"))).toBe(false);
    expect(await sessionCount()).toBe(0);
  });

  test("an owner rebind to another GitHub account ends the former owner's passkeys with their sessions", async () => {
    const former = createAuth(CONFIG, pg.db);
    const { cookie } = await signIn(former, OCTOCAT);
    const authenticator = softwareAuthenticator(BASE);
    expect((await ceremony(former, "register", authenticator, cookie)).status).toBe(200);
    const [octocat] = await pg.db.select({ id: schema.users.id }).from(schema.users);

    const handedOver = createAuth({ ...CONFIG, ownerLogin: "hubot", ownerId: String(HUBOT.id) }, pg.db);
    expect((await signIn(handedOver, HUBOT)).callback.headers.get("location")).toBe("/");
    expect(await pg.db.select().from(schema.passkeys).where(eq(schema.passkeys.userId, octocat!.id))).toEqual([]);
    expect(await pg.db.select().from(schema.sessions).where(eq(schema.sessions.userId, octocat!.id))).toEqual([]);
    expect((await ceremony(handedOver, "authenticate", authenticator)).status).not.toBe(200);
  });
});

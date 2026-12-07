import { migrate } from "@factory/db/migrate";
import { createDatabase, type Database, schema } from "@factory/db";
import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { type Auth, type AuthConfig, createAuth, HTTP_AUTH_ROUTES } from "./auth";
import { softwareAuthenticator } from "./test-authenticator";
import { OCTOCAT, signIn } from "./test-sign-in";

const BASE = "http://factory.test";
const CONFIG: AuthConfig = {
  secret: "test-secret-at-least-thirty-two-characters",
  baseURL: BASE,
  github: { clientId: "dummy-client-id", clientSecret: "dummy-client-secret" },
  ownerLogin: "octocat",
  ownerId: undefined,
};

const cookiesOf = (response: Response) => response.headers.getSetCookie().map((cookie) => cookie.split(";")[0] ?? "");
const joined = (...cookies: (string | string[])[]) => cookies.flat().filter(Boolean).join("; ");

type Authenticator = ReturnType<typeof softwareAuthenticator>;

async function ceremony(auth: Auth, kind: "register" | "authenticate", authenticator: Authenticator, cookie = "", name?: string) {
  const query = name ? `?name=${encodeURIComponent(name)}` : "";
  const options = await auth.handler(new Request(`${BASE}/api/auth/passkey/generate-${kind}-options${query}`, { headers: { cookie } }));
  if (options.status !== 200) return options;
  const { challenge } = (await options.json()) as { challenge: string };
  const response = kind === "register" ? authenticator.create(challenge) : authenticator.get(challenge);
  const verify = kind === "register" ? "verify-registration" : "verify-authentication";
  return auth.handler(
    new Request(`${BASE}/api/auth/passkey/${verify}`, {
      method: "POST",
      headers: { cookie: joined(cookie, cookiesOf(options)), origin: BASE, "content-type": "application/json" },
      body: JSON.stringify({ response, ...(name ? { name } : {}) }),
    }),
  );
}

describe("the passkey routes Better Auth serves over HTTP", () => {
  test("are exactly the two ceremonies, besides the GitHub callback", () => {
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
});

import { actorOf } from "@factory/core";
import { migrate } from "@factory/db/migrate";
import { createDatabase, type Database, schema } from "@factory/db";
import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { type Auth, authConfig, type AuthConfig, authorizeOwner, createAuth, deniedPath } from "./auth";
import { HUBOT, OCTOCAT, signIn } from "./test-sign-in";

const BASE = "http://factory.test";
const CONFIG: AuthConfig = {
  secret: "test-secret-at-least-thirty-two-characters",
  baseURL: BASE,
  github: { clientId: "dummy-client-id", clientSecret: "dummy-client-secret" },
  ownerLogin: "Octocat",
  ownerId: undefined,
};

const STRAY = "stray";

async function insertStray(pg: Database): Promise<void> {
  const now = new Date();
  await pg.db.insert(schema.users).values({ id: STRAY, name: "Stray", email: "stray@example.com", emailVerified: true, githubLogin: "stray", createdAt: now, updatedAt: now });
  await pg.db.insert(schema.sessions).values({ id: "stray-session", token: "stray-token", userId: STRAY, expiresAt: new Date(now.getTime() + 3_600_000), createdAt: now, updatedAt: now });
}

const CUSTOM_URL = "https://factory.example";
const RENDER_URL = "https://factory-web.onrender.com";
const ENV = { BETTER_AUTH_SECRET: "test-secret-at-least-thirty-two-characters", GITHUB_CLIENT_ID: "dummy-client-id", GITHUB_CLIENT_SECRET: "secret" };

describe("authConfig", () => {
  test("names every missing variable, the base URL as either of its sources", () => {
    expect(() => authConfig({ GITHUB_CLIENT_ID: "id" })).toThrow("set BETTER_AUTH_SECRET, GITHUB_CLIENT_SECRET, BETTER_AUTH_URL or RENDER_EXTERNAL_URL.");
  });

  test.each([
    ["BETTER_AUTH_URL alone", { BETTER_AUTH_URL: CUSTOM_URL }, CUSTOM_URL],
    ["RENDER_EXTERNAL_URL as the fallback", { RENDER_EXTERNAL_URL: RENDER_URL }, RENDER_URL],
    ["BETTER_AUTH_URL over RENDER_EXTERNAL_URL", { BETTER_AUTH_URL: CUSTOM_URL, RENDER_EXTERNAL_URL: RENDER_URL }, CUSTOM_URL],
  ])("takes the base URL from %s", (_, urls, baseURL) => {
    expect(authConfig({ ...ENV, ...urls }).baseURL).toBe(baseURL);
  });

  test("leaves the owner login optional, so its absence is a refusal rather than a crash", () => {
    const env = { ...ENV, BETTER_AUTH_URL: BASE };
    expect(authConfig(env).ownerLogin).toBeUndefined();
    expect(authConfig({ ...env, FACTORY_OWNER_GITHUB_LOGIN: "octocat" }).ownerLogin).toBe("octocat");
  });
});

describe("deniedPath", () => {
  test("sends a signed-out request to sign-in and a refused one to the refusal page with its reason", () => {
    expect(deniedPath({ kind: "signed_out" })).toBe("/sign-in");
    expect(deniedPath({ kind: "refused", refusal: { reason: "owner_account_mismatch", githubLogin: "octocat", githubId: "1", setting: "FACTORY_OWNER_GITHUB_LOGIN" } })).toBe(
      "/sign-in/error?error=owner_account_mismatch",
    );
  });
});

describeDb("GitHub sign-in through Better Auth's callback", () => {
  let database: TestDatabase;
  let pg: Database;
  const counts = async () => ({ users: (await pg.db.select().from(schema.users)).length, sessions: (await pg.db.select().from(schema.sessions)).length });
  const binding = async () => pg.db.select({ githubId: schema.ownerBinding.githubId, githubLogin: schema.ownerBinding.githubLogin }).from(schema.ownerBinding);
  const errorOf = (callback: Response) => new URL(callback.headers.get("location") ?? "", BASE).searchParams.get("error");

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

  test("asks GitHub for the login scopes only, with our client id and callback", async () => {
    const { authorizeUrl } = await signIn(createAuth(CONFIG, pg.db), OCTOCAT);
    expect(authorizeUrl.origin + authorizeUrl.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(authorizeUrl.searchParams.get("client_id")).toBe("dummy-client-id");
    expect(authorizeUrl.searchParams.get("scope")).toBe("read:user user:email");
    expect(authorizeUrl.searchParams.get("redirect_uri")).toBe(`${BASE}/api/auth/callback/github`);
  });

  test.each([
    ["BETTER_AUTH_URL when both are set", { BETTER_AUTH_URL: CUSTOM_URL, RENDER_EXTERNAL_URL: RENDER_URL }, CUSTOM_URL],
    ["RENDER_EXTERNAL_URL when BETTER_AUTH_URL is unset", { RENDER_EXTERNAL_URL: RENDER_URL }, RENDER_URL],
  ])("sends GitHub back to %s", async (_, urls, base) => {
    const { authorizeUrl } = await signIn(createAuth(authConfig({ ...ENV, ...urls }), pg.db), OCTOCAT, base);
    expect(authorizeUrl.searchParams.get("redirect_uri")).toBe(`${base}/api/auth/callback/github`);
  });

  test("the owner gets a session that knows their GitHub login, whatever its case", async () => {
    const auth = createAuth(CONFIG, pg.db);
    const { callback, cookie } = await signIn(auth, OCTOCAT);
    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).toBe("/");
    const session = await auth.api.getSession({ headers: new Headers({ cookie }) });
    expect(session?.user.githubLogin).toBe("octocat");
    expect(await counts()).toEqual({ users: 1, sessions: 1 });
  });

  test("the signed-in user cannot rewrite the GitHub login the dashboard shows", async () => {
    const auth = createAuth(CONFIG, pg.db);
    const { cookie } = await signIn(auth, OCTOCAT);
    const update = await auth.handler(
      new Request(`${BASE}/api/auth/update-user`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: BASE, cookie },
        body: JSON.stringify({ githubLogin: "hubot" }),
      }),
    );
    expect(update.status).toBe(404);
    expect((await auth.api.getSession({ headers: new Headers({ cookie }) }))?.user.githubLogin).toBe("octocat");
  });

  test("another GitHub account is sent to the refusal page and leaves no user or session", async () => {
    const { callback, cookie } = await signIn(createAuth(CONFIG, pg.db), HUBOT);
    const location = new URL(callback.headers.get("location") ?? "", BASE);
    expect(location.pathname).toBe("/sign-in/error");
    expect(location.searchParams.get("error")).toBe("not_invited");
    expect(cookie).not.toContain("session_token");
    expect(await counts()).toEqual({ users: 0, sessions: 0 });
  });

  test("a former owner is refused once the owner login changes", async () => {
    await signIn(createAuth(CONFIG, pg.db), OCTOCAT);
    const { callback } = await signIn(createAuth({ ...CONFIG, ownerLogin: "hubot" }, pg.db), OCTOCAT);
    expect(new URL(callback.headers.get("location") ?? "", BASE).searchParams.get("error")).toBe("not_invited");
    expect(await counts()).toEqual({ users: 1, sessions: 1 });
  });

  test("with no owner configured, even the would-be owner is refused with that reason", async () => {
    const { callback } = await signIn(createAuth({ ...CONFIG, ownerLogin: undefined }, pg.db), OCTOCAT);
    expect(new URL(callback.headers.get("location") ?? "", BASE).searchParams.get("error")).toBe("owner_not_configured");
    expect(await counts()).toEqual({ users: 0, sessions: 0 });
  });

  test("the owner's first sign-in binds the owner login to their GitHub id", async () => {
    await signIn(createAuth(CONFIG, pg.db), OCTOCAT);
    expect(await binding()).toEqual([{ githubId: "583231", githubLogin: "octocat" }]);
    expect(await pg.db.select({ accountId: schema.accounts.accountId }).from(schema.accounts)).toEqual([{ accountId: "583231" }]);
  });

  test("a released owner login, now held by another GitHub account, is refused and leaves no new user or session", async () => {
    const auth = createAuth(CONFIG, pg.db);
    await signIn(auth, OCTOCAT);
    const squatter = { id: 999_999, login: "octocat", name: "Not the Octocat", email: "squatter@example.com", avatar_url: "https://avatars.example/squatter" };
    const { callback, cookie } = await signIn(auth, squatter);
    expect(errorOf(callback)).toBe("owner_account_mismatch");
    expect(cookie).not.toContain("session_token");
    expect(await counts()).toEqual({ users: 1, sessions: 1 });
    expect(await binding()).toEqual([{ githubId: "583231", githubLogin: "octocat" }]);
  });

  test("an owner who renames on GitHub is refused until the operator follows, then keeps the same binding id", async () => {
    await signIn(createAuth(CONFIG, pg.db), OCTOCAT);
    const renamed = { ...OCTOCAT, login: "octocat-new" };
    const refused = await signIn(createAuth(CONFIG, pg.db), renamed);
    expect(errorOf(refused.callback)).toBe("not_invited");

    const followed = createAuth({ ...CONFIG, ownerLogin: "octocat-new" }, pg.db);
    const { callback, cookie } = await signIn(followed, renamed);
    expect(callback.headers.get("location")).toBe("/");
    expect((await followed.api.getSession({ headers: new Headers({ cookie }) }))?.user.githubLogin).toBe("octocat-new");
    expect(await binding()).toEqual([{ githubId: "583231", githubLogin: "octocat-new" }]);
    expect(await counts()).toEqual({ users: 1, sessions: 2 });
  });

  test("changing the owner login to another account's login is refused, and leaves the binding and the owner's sessions", async () => {
    await signIn(createAuth(CONFIG, pg.db), OCTOCAT);
    const { callback, cookie } = await signIn(createAuth({ ...CONFIG, ownerLogin: "hubot" }, pg.db), HUBOT);
    expect(errorOf(callback)).toBe("owner_account_mismatch");
    expect(cookie).not.toContain("session_token");
    expect(await binding()).toEqual([{ githubId: "583231", githubLogin: "octocat" }]);
    expect(await counts()).toEqual({ users: 1, sessions: 1 });
  });

  test("the id pin hands the factory to another account and purges every session of the former owner, and only theirs", async () => {
    const former = createAuth(CONFIG, pg.db);
    const { cookie: formerCookie } = await signIn(former, OCTOCAT);
    await signIn(former, OCTOCAT);
    await insertStray(pg);
    const handedOver = createAuth({ ...CONFIG, ownerLogin: "hubot", ownerId: String(HUBOT.id) }, pg.db);
    const { callback, cookie } = await signIn(handedOver, HUBOT);
    expect(callback.headers.get("location")).toBe("/");
    expect(await binding()).toEqual([{ githubId: "480938", githubLogin: "hubot" }]);
    expect(await counts()).toEqual({ users: 3, sessions: 2 });
    expect(await pg.db.select({ id: schema.sessions.id }).from(schema.sessions).where(eq(schema.sessions.userId, STRAY))).toEqual([{ id: "stray-session" }]);
    expect((await handedOver.api.getSession({ headers: new Headers({ cookie }) }))?.user.githubLogin).toBe("hubot");
    expect(await handedOver.api.getSession({ headers: new Headers({ cookie: formerCookie }) })).toBeNull();
  });

  test("keeps none of the user's GitHub OAuth tokens, on the first sign-in or a later one", async () => {
    const auth = createAuth(CONFIG, pg.db);
    const tokens = () => pg.db.select({ access: schema.accounts.accessToken, refresh: schema.accounts.refreshToken, id: schema.accounts.idToken }).from(schema.accounts);
    await signIn(auth, OCTOCAT);
    expect(await tokens()).toEqual([{ access: null, refresh: null, id: null }]);
    await signIn(auth, OCTOCAT);
    expect(await tokens()).toEqual([{ access: null, refresh: null, id: null }]);
  });

  test.each(["/sign-in/social", "/sign-in/email", "/sign-up/email", "/list-sessions", "/list-accounts", "/account-info", "/get-access-token", "/refresh-token", "/link-social", "/update-session", "/get-session", "/sign-out", "/delete-user"])(
    "serves no %s route over HTTP, even to the owner",
    async (path) => {
      const auth = createAuth(CONFIG, pg.db);
      const { cookie } = await signIn(auth, OCTOCAT);
      for (const method of ["GET", "POST"]) {
        const response = await auth.handler(
          new Request(`${BASE}/api/auth${path}`, { method, headers: { "content-type": "application/json", origin: BASE, cookie }, ...(method === "POST" ? { body: "{}" } : {}) }),
        );
        expect(response.status).toBe(404);
      }
    },
  );

  test("an account that loses the race to bind the owner login reads the winner and is refused", async () => {
    const rival = await pg.pool.connect();
    try {
      await rival.query("begin");
      await rival.query("insert into owner_binding (github_id, github_login) values ('583231', 'octocat')");
      const loser = authorizeOwner(pg.db, { ownerLogin: "octocat", ownerId: undefined }, { id: "999999", login: "octocat" });
      while ((await rival.query("select 1 from pg_locks where not granted")).rowCount === 0) await Bun.sleep(5);
      await rival.query("commit");
      expect(await loser).toMatchObject({ kind: "refuse", refusal: { reason: "owner_account_mismatch" } });
    } finally {
      rival.release();
    }
    expect(await binding()).toEqual([{ githubId: "583231", githubLogin: "octocat" }]);
  });
});

describeDb("the per-request admission check", () => {
  let database: TestDatabase;
  let pg: Database;
  const sessionCount = async () => (await pg.db.select().from(schema.sessions)).length;
  const admit = (auth: Auth, cookie: string) => auth.admit(new Headers({ cookie }));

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

  test("admits the owner's session as a principal with the owner role", async () => {
    const auth = createAuth(CONFIG, pg.db);
    const { cookie } = await signIn(auth, OCTOCAT);
    const [session] = await pg.db.select({ id: schema.sessions.id, userId: schema.sessions.userId }).from(schema.sessions);
    expect(await admit(auth, cookie)).toEqual({
      kind: "admitted",
      principal: { id: session!.userId, actor: actorOf(session!.userId), login: "octocat", role: "owner" },
      sessionId: session!.id,
    });
  });

  test("sends a request without a session to sign-in", async () => {
    expect(await admit(createAuth(CONFIG, pg.db), "")).toEqual({ kind: "signed_out" });
  });

  test("once the operator changes the owner login, rejects the former owner's next request and deletes all their sessions", async () => {
    const before = createAuth(CONFIG, pg.db);
    const { cookie } = await signIn(before, OCTOCAT);
    await signIn(before, OCTOCAT);
    expect(await sessionCount()).toBe(2);

    const after = createAuth({ ...CONFIG, ownerLogin: "hubot" }, pg.db);
    expect(await admit(after, cookie)).toEqual({ kind: "refused", refusal: { reason: "not_invited", githubLogin: "octocat" } });
    expect(await sessionCount()).toBe(0);
    expect(await admit(after, cookie)).toEqual({ kind: "signed_out" });
  });

  test("rejects a session whose GitHub account is no longer the bound one", async () => {
    const auth = createAuth(CONFIG, pg.db);
    const { cookie } = await signIn(auth, OCTOCAT);
    await pg.db.update(schema.ownerBinding).set({ githubId: "999999" });
    expect(await admit(auth, cookie)).toMatchObject({ kind: "refused", refusal: { reason: "owner_account_mismatch" } });
    expect(await sessionCount()).toBe(0);
  });

  test("a first bind on the owner's next request leaves every other user's sessions alone", async () => {
    const auth = createAuth(CONFIG, pg.db);
    const { cookie } = await signIn(auth, OCTOCAT);
    await insertStray(pg);
    await pg.db.delete(schema.ownerBinding);
    expect(await admit(auth, cookie)).toMatchObject({ kind: "admitted" });
    expect(await sessionCount()).toBe(2);
  });

  test("binds the owner from a session that predates the binding", async () => {
    const auth = createAuth(CONFIG, pg.db);
    const { cookie } = await signIn(auth, OCTOCAT);
    await pg.db.delete(schema.ownerBinding);
    expect(await admit(auth, cookie)).toMatchObject({ kind: "admitted" });
    expect(await pg.db.select({ githubId: schema.ownerBinding.githubId }).from(schema.ownerBinding)).toEqual([{ githubId: "583231" }]);
  });
});

describeDb("the session gate", () => {
  let database: TestDatabase;
  let pg: Database;
  const sessionsOf = async (userId: string) => pg.db.select({ id: schema.sessions.id }).from(schema.sessions).where(eq(schema.sessions.userId, userId));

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

  test("the owner's first sign-in stores their GitHub account before the gate checks the new session", async () => {
    const auth = createAuth(CONFIG, pg.db);
    const { callback } = await signIn(auth, OCTOCAT);
    expect(callback.headers.get("location")).toBe("/");
    const [user] = await pg.db.select({ id: schema.users.id }).from(schema.users);
    expect(await sessionsOf(user!.id)).toHaveLength(1);
    expect(await auth.admitUser(user!.id)).toMatchObject({ kind: "admitted", principal: { login: "octocat", role: "owner" } });
  });

  test("refuses a session for a user who is not admitted, and ends the sessions they already hold", async () => {
    const auth = createAuth(CONFIG, pg.db);
    await insertStray(pg);
    expect(await (await auth.$context).internalAdapter.createSession(STRAY)).toBeNull();
    expect(await sessionsOf(STRAY)).toEqual([]);
    expect(await auth.admitUser(STRAY)).toEqual({ kind: "refused", refusal: { reason: "not_invited", githubLogin: "stray" } });
  });

  test("admits a new session for the owner outside the OAuth callback", async () => {
    const auth = createAuth(CONFIG, pg.db);
    await signIn(auth, OCTOCAT);
    const [user] = await pg.db.select({ id: schema.users.id }).from(schema.users);
    const created = await (await auth.$context).internalAdapter.createSession(user!.id);
    expect(created?.userId).toBe(user!.id);
    expect(await sessionsOf(user!.id)).toHaveLength(2);
  });
});

import { migrate } from "@factory/db/migrate";
import { createDatabase, type Database, schema } from "@factory/db";
import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { type Auth, authConfig, type AuthConfig, createAuth } from "./auth";

const BASE = "http://factory.test";
const CONFIG: AuthConfig = {
  secret: "test-secret-at-least-thirty-two-characters",
  baseURL: BASE,
  github: { clientId: "dummy-client-id", clientSecret: "dummy-client-secret" },
  ownerLogin: "Octocat",
};

const GITHUB_USERS = {
  octocat: { id: 583231, login: "octocat", name: "The Octocat", email: "octocat@example.com", avatar_url: "https://avatars.example/octocat" },
  hubot: { id: 480938, login: "hubot", name: "Hubot", email: "hubot@example.com", avatar_url: "https://avatars.example/hubot" },
};
type GitHubUser = keyof typeof GITHUB_USERS;

function fakeGitHub(as: GitHubUser) {
  const realFetch = globalThis.fetch;
  const profile = GITHUB_USERS[as];
  const routes: Record<string, () => unknown> = {
    "https://github.com/login/oauth/access_token": () => ({ access_token: `token-${as}`, token_type: "bearer", scope: "read:user,user:email" }),
    "https://api.github.com/user": () => profile,
    "https://api.github.com/user/emails": () => [{ email: profile.email, primary: true, verified: true }],
  };
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : input.toString();
    const route = routes[url.split("?")[0] ?? ""];
    if (!route) return realFetch(input, init);
    return Response.json(route());
  }, realFetch);
  return () => {
    globalThis.fetch = realFetch;
  };
}

const cookiesOf = (response: Response) => response.headers.getSetCookie().map((cookie) => cookie.split(";")[0]).join("; ");

async function signIn(auth: Auth, as: GitHubUser, base = BASE) {
  const restore = fakeGitHub(as);
  try {
    const start = await auth.handler(
      new Request(`${base}/api/auth/sign-in/social`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: base },
        body: JSON.stringify({ provider: "github", callbackURL: "/" }),
      }),
    );
    const { url } = (await start.json()) as { url: string };
    const state = new URL(url).searchParams.get("state") ?? "";
    const callback = await auth.handler(
      new Request(`${base}/api/auth/callback/github?code=code-${as}&state=${encodeURIComponent(state)}`, { headers: { cookie: cookiesOf(start) } }),
    );
    return { authorizeUrl: new URL(url), callback, cookie: cookiesOf(callback) };
  } finally {
    restore();
  }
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

describeDb("GitHub sign-in through Better Auth's callback", () => {
  let database: TestDatabase;
  let pg: Database;
  const counts = async () => ({ users: (await pg.db.select().from(schema.users)).length, sessions: (await pg.db.select().from(schema.sessions)).length });

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 2);
  });
  afterEach(async () => {
    await pg.db.delete(schema.users);
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  test("asks GitHub for the login scopes only, with our client id and callback", async () => {
    const { authorizeUrl } = await signIn(createAuth(CONFIG, pg.db), "octocat");
    expect(authorizeUrl.origin + authorizeUrl.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(authorizeUrl.searchParams.get("client_id")).toBe("dummy-client-id");
    expect(authorizeUrl.searchParams.get("scope")).toBe("read:user user:email");
    expect(authorizeUrl.searchParams.get("redirect_uri")).toBe(`${BASE}/api/auth/callback/github`);
  });

  test.each([
    ["BETTER_AUTH_URL when both are set", { BETTER_AUTH_URL: CUSTOM_URL, RENDER_EXTERNAL_URL: RENDER_URL }, CUSTOM_URL],
    ["RENDER_EXTERNAL_URL when BETTER_AUTH_URL is unset", { RENDER_EXTERNAL_URL: RENDER_URL }, RENDER_URL],
  ])("sends GitHub back to %s", async (_, urls, base) => {
    const { authorizeUrl } = await signIn(createAuth(authConfig({ ...ENV, ...urls }), pg.db), "octocat", base);
    expect(authorizeUrl.searchParams.get("redirect_uri")).toBe(`${base}/api/auth/callback/github`);
  });

  test("the owner gets a session that knows their GitHub login, whatever its case", async () => {
    const auth = createAuth(CONFIG, pg.db);
    const { callback, cookie } = await signIn(auth, "octocat");
    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).toBe("/");
    const session = await auth.api.getSession({ headers: new Headers({ cookie }) });
    expect(session?.user.githubLogin).toBe("octocat");
    expect(await counts()).toEqual({ users: 1, sessions: 1 });
  });

  test("the signed-in user cannot rewrite the GitHub login the dashboard shows", async () => {
    const auth = createAuth(CONFIG, pg.db);
    const { cookie } = await signIn(auth, "octocat");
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
    const { callback, cookie } = await signIn(createAuth(CONFIG, pg.db), "hubot");
    const location = new URL(callback.headers.get("location") ?? "", BASE);
    expect(location.pathname).toBe("/sign-in/error");
    expect(location.searchParams.get("error")).toBe("not_invited");
    expect(cookie).not.toContain("session_token");
    expect(await counts()).toEqual({ users: 0, sessions: 0 });
  });

  test("a former owner is refused once the owner login changes", async () => {
    await signIn(createAuth(CONFIG, pg.db), "octocat");
    const { callback } = await signIn(createAuth({ ...CONFIG, ownerLogin: "hubot" }, pg.db), "octocat");
    expect(new URL(callback.headers.get("location") ?? "", BASE).searchParams.get("error")).toBe("not_invited");
    expect(await counts()).toEqual({ users: 1, sessions: 1 });
  });

  test("with no owner configured, even the would-be owner is refused with that reason", async () => {
    const { callback } = await signIn(createAuth({ ...CONFIG, ownerLogin: undefined }, pg.db), "octocat");
    expect(new URL(callback.headers.get("location") ?? "", BASE).searchParams.get("error")).toBe("owner_not_configured");
    expect(await counts()).toEqual({ users: 0, sessions: 0 });
  });
});

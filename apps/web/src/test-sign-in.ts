import type { Auth } from "./auth";

export type GitHubProfile = { id: number; login: string; name: string; email: string; avatar_url: string };
export const OCTOCAT: GitHubProfile = { id: 583231, login: "octocat", name: "The Octocat", email: "octocat@example.com", avatar_url: "https://avatars.example/octocat" };
export const HUBOT: GitHubProfile = { id: 480938, login: "hubot", name: "Hubot", email: "hubot@example.com", avatar_url: "https://avatars.example/hubot" };

function fakeGitHub(profile: GitHubProfile) {
  const realFetch = globalThis.fetch;
  const routes: Record<string, () => unknown> = {
    "https://github.com/login/oauth/access_token": () => ({ access_token: `token-${profile.id}`, token_type: "bearer", scope: "read:user,user:email" }),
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

/** Signs in through Better Auth's real OAuth callback, with GitHub answered by a fake. */
export async function signIn(auth: Auth, profile: GitHubProfile, base = "http://factory.test") {
  const restore = fakeGitHub(profile);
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
      new Request(`${base}/api/auth/callback/github?code=code-${profile.id}&state=${encodeURIComponent(state)}`, { headers: { cookie: cookiesOf(start) } }),
    );
    return { authorizeUrl: new URL(url), callback, cookie: cookiesOf(callback) };
  } finally {
    restore();
  }
}


import { type Auth, inviteData } from "./auth";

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

/**
 * Runs GitHub sign-in as the invite landing page starts it when `invite` is given, and as the sign-in page does otherwise.
 * `whileAtGitHub` runs after the sign-in started and before GitHub calls back.
 */
export async function signIn(auth: Auth, profile: GitHubProfile, base = "http://factory.test", invite?: string, whileAtGitHub?: () => Promise<void>) {
  const restore = fakeGitHub(profile);
  try {
    const body = { provider: "github", callbackURL: "/", ...(invite === undefined ? {} : { additionalData: inviteData(invite) }) };
    const start = await auth.api.signInSocial({ body, headers: new Headers({ origin: base }), asResponse: true });
    const { url } = (await start.json()) as { url: string };
    const state = new URL(url).searchParams.get("state") ?? "";
    await whileAtGitHub?.();
    const callback = await auth.handler(
      new Request(`${base}/api/auth/callback/github?code=code-${profile.id}&state=${encodeURIComponent(state)}`, { headers: { cookie: cookiesOf(start) } }),
    );
    return { authorizeUrl: new URL(url), callback, cookie: cookiesOf(callback) };
  } finally {
    restore();
  }
}


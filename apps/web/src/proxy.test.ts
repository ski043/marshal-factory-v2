import { expect, test } from "bun:test";
import { config, denied, isPublicPath } from "./proxy";
import { contentSecurityPolicy } from "./security";

test.each(["/sign-in", "/sign-in/error", "/api/auth/callback/github", "/api/health"])("lets %p through without a session", (path) => {
  expect(isPublicPath(path)).toBe(true);
});

test("slack's two request urls are public, and nothing else under /api/slack", () => {
  expect(isPublicPath("/api/slack/commands")).toBe(true);
  expect(isPublicPath("/api/slack/interactions")).toBe(true);
  expect(isPublicPath("/api/slack/other")).toBe(false);
});

test("the webhook path is public", () => {
  expect(isPublicPath("/api/github/webhook")).toBe(true);
  expect(isPublicPath("/api/github/webhook/extra")).toBe(false);
  expect(isPublicPath("/api/github")).toBe(false);
});

test.each(["/", "/jobs", "/sign-in-later", "/api/healthz", "/api/jobs", "/api/auth"])("gates %p", (path) => {
  expect(isPublicPath(path)).toBe(false);
});

test("a signed-out page request goes to sign-in and comes back to the page, and a refused one goes to the refusal page", () => {
  const page = denied(new URL("http://factory.test/jobs/dashboard:1?tab=log"), { kind: "signed_out" });
  expect([page.status, page.headers.get("location")]).toEqual([307, "http://factory.test/sign-in?next=%2Fjobs%2Fdashboard%3A1%3Ftab%3Dlog"]);
  expect(denied(new URL("http://factory.test/account/link/slack"), { kind: "signed_out" }).headers.get("location")).toBe("http://factory.test/sign-in?next=%2Faccount%2Flink%2Fslack");
  expect(denied(new URL("http://factory.test/"), { kind: "signed_out" }).headers.get("location")).toBe("http://factory.test/sign-in");
  const refused = denied(new URL("http://factory.test/"), { kind: "refused", refusal: { reason: "not_invited", githubLogin: "hubot" } });
  expect(refused.headers.get("location")).toBe("http://factory.test/sign-in/error?error=not_invited");
});

test("a signed-out API request, such as the live feed, gets a 401 instead of a redirect", () => {
  const response = denied(new URL("http://factory.test/api/jobs/dashboard:1/stream"), { kind: "signed_out" });
  expect([response.status, response.headers.get("location")]).toEqual([401, null]);
});

test("the page policy runs only nonced scripts, cannot be framed, and posts forms only to itself, GitHub, and the link providers a link form redirects to", () => {
  const directives = Object.fromEntries(
    contentSecurityPolicy("abc123", false)
      .split("; ")
      .map((directive) => [directive.split(" ")[0], directive.split(" ").slice(1).join(" ")]),
  );
  expect(directives).toMatchObject({
    "script-src": "'self' 'nonce-abc123' 'strict-dynamic'",
    "frame-ancestors": "'none'",
    "base-uri": "'self'",
    "object-src": "'none'",
    "form-action": "'self' https://github.com https://slack.com https://linear.app",
    "connect-src": "'self'",
  });
  expect(contentSecurityPolicy("abc123", true)).toContain("'unsafe-eval'");
});

test("the gate runs on every path but the model proxy, which authenticates by turn token", () => {
  const gated = (path: string) => config.matcher.some((pattern) => new RegExp(`^${pattern}$`).test(path));
  expect(["/", "/jobs", "/api/jobs/x/stream", "/api/llmx", "/api/llm"].filter(gated)).toEqual(["/", "/jobs", "/api/jobs/x/stream", "/api/llmx", "/api/llm"]);
  expect(["/api/llm/v1/messages", "/api/llm/api/hello"].filter(gated)).toEqual([]);
});

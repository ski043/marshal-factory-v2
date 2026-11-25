import { expect, test } from "bun:test";
import { denied, isPublicPath } from "./proxy";

test.each(["/sign-in", "/sign-in/error", "/api/auth/callback/github", "/api/health"])("lets %p through without a session", (path) => {
  expect(isPublicPath(path)).toBe(true);
});

test.each(["/", "/jobs", "/sign-in-later", "/api/healthz", "/api/jobs", "/api/auth"])("gates %p", (path) => {
  expect(isPublicPath(path)).toBe(false);
});

test("a signed-out page request goes to sign-in, and a refused one to the refusal page", () => {
  const page = denied(new URL("http://factory.test/jobs/dashboard:1"), { kind: "signed_out" });
  expect([page.status, page.headers.get("location")]).toEqual([307, "http://factory.test/sign-in"]);
  const refused = denied(new URL("http://factory.test/"), { kind: "refused", refusal: { reason: "not_invited", githubLogin: "hubot" } });
  expect(refused.headers.get("location")).toBe("http://factory.test/sign-in/error?error=not_invited");
});

test("a signed-out API request, such as the live feed, gets a 401 instead of a redirect", () => {
  const response = denied(new URL("http://factory.test/api/jobs/dashboard:1/stream"), { kind: "signed_out" });
  expect([response.status, response.headers.get("location")]).toEqual([401, null]);
});

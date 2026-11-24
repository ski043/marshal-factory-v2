import { expect, test } from "bun:test";
import { isPublicPath } from "./proxy";

test.each(["/sign-in", "/sign-in/error", "/api/auth/callback/github", "/api/health"])("lets %p through without a session", (path) => {
  expect(isPublicPath(path)).toBe(true);
});

test.each(["/", "/jobs", "/sign-in-later", "/api/healthz", "/api/jobs", "/api/auth"])("gates %p", (path) => {
  expect(isPublicPath(path)).toBe(false);
});

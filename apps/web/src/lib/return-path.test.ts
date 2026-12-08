import { expect, test } from "bun:test";
import { returnPath, signInPath } from "./return-path";

test.each([
  ["/account", "/account"],
  ["/account/link/slack", "/account/link/slack"],
  ["/jobs/dashboard:1?tab=log", "/jobs/dashboard:1?tab=log"],
  ["/account#linked-accounts", "/account"],
  ["/a/../account", "/account"],
])("keeps the same-site path %p", (value, expected) => {
  expect(returnPath(value)).toBe(expected);
});

test.each([
  "//evil.test/x",
  "/\\evil.test",
  "/.//evil.test",
  "/a/..//evil.test",
  "/%2e//evil.test",
  "/%2E%2E//evil.test",
  "/x/\t/y",
  "/account\n",
  "/account\u0000",
  "https://evil.test/x",
  "evil.test",
  "",
  "/",
  "/sign-in",
  "/sign-in/error?error=x",
  "/account/link/slack/callback?state=s&code=c",
  "/account/link/linear/callback",
  "/account/link/slack/callback/",
  "/account/%6cink/slack/callback",
  "/account/link/%73lack/%63allback",
  "/account/link/%E0%A4%A/callback",
  null,
  42,
])("refuses %p", (value) => {
  expect(returnPath(value)).toBeNull();
});

test("refuses a repeated query parameter", () => {
  expect(returnPath(["/account"])).toBeNull();
});

test("the sign-in path carries the return path only when there is one", () => {
  expect(signInPath("/account/link/slack")).toBe("/sign-in?next=%2Faccount%2Flink%2Fslack");
  expect(signInPath(null)).toBe("/sign-in");
});

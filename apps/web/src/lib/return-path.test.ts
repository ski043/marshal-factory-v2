import { expect, test } from "bun:test";
import { returnPath, signInPath } from "./return-path";

test.each([
  ["/account/link/slack", "/account/link/slack"],
  ["/jobs/dashboard:1?tab=log", "/jobs/dashboard:1?tab=log"],
  ["/account/link/slack#frag", "/account/link/slack"],
])("keeps the same-site path %p", (value, expected) => {
  expect(returnPath(value)).toBe(expected);
});

test.each(["//evil.test/x", "/\\evil.test", "https://evil.test/x", "evil.test", "", "/", "/sign-in", "/sign-in/error?error=x", null, 42])("refuses %p", (value) => {
  expect(returnPath(value)).toBeNull();
});

test("refuses a repeated query parameter", () => {
  expect(returnPath(["/account"])).toBeNull();
});

test("the sign-in path carries the return path only when there is one", () => {
  expect(signInPath("/account/link/slack")).toBe("/sign-in?next=%2Faccount%2Flink%2Fslack");
  expect(signInPath(null)).toBe("/sign-in");
});

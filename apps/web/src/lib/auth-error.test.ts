import { expect, test } from "bun:test";
import { errorCodeOf } from "./auth-error";

test("a string code is read and anything else is no code", () => {
  expect(errorCodeOf({ code: "SESSION_NOT_FRESH", message: "Session is not fresh" })).toBe("SESSION_NOT_FRESH");
  expect(errorCodeOf({ code: 403 })).toBeNull();
  expect(errorCodeOf({ message: "no code" })).toBeNull();
});

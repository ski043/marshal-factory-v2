import { expect, test } from "bun:test";
import { addPasskeyError } from "./add-passkey-form";

test("an old session is told to sign in again, and any other refusal keeps Better Auth's message", () => {
  expect(addPasskeyError({ code: "SESSION_NOT_FRESH", message: "Session is not fresh" })).toBe("Your sign-in is more than a day old. Sign out and sign in again to add a passkey.");
  expect(addPasskeyError({ code: "SOMETHING", message: "Passkey registration failed" })).toBe("Passkey registration failed");
  expect(addPasskeyError({})).toBe("The passkey was not added.");
});

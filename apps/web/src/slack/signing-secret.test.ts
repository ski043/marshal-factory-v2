import { beforeEach, expect, test } from "bun:test";
import { cachedSigningSecret, forgetSigningSecret } from "./signing-secret";

beforeEach(forgetSigningSecret);

test("the signing secret is unsealed once for requests close together, again after a save, and again after the cache expires", async () => {
  let reads = 0;
  const read = async () => `secret-${++reads}`;
  expect(await cachedSigningSecret(read, 0)).toBe("secret-1");
  expect(await cachedSigningSecret(read, 29_000)).toBe("secret-1");
  forgetSigningSecret();
  expect(await cachedSigningSecret(read, 29_500)).toBe("secret-2");
  expect(await cachedSigningSecret(read, 60_000)).toBe("secret-3");
});

test("a failed read is not cached", async () => {
  let fail = true;
  const read = async () => {
    if (fail) throw new Error("database down");
    return "secret";
  };
  await expect(cachedSigningSecret(read, 0)).rejects.toThrow("database down");
  fail = false;
  expect(await cachedSigningSecret(read, 1)).toBe("secret");
});

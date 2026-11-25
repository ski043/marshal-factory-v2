import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { needsReseal, seal, sealingKeysFrom, unseal } from "./sealed";

const OLD_KEY = "old-format-test-key-0123456789abcdef";
const SEALED_BY_V1 = "v1.phCPcWh0YKFAc4jKF3Yf9qIFnWZyXOZMQfcI33jNNFSVd8rOIwZdQQ";
const newKey = () => randomBytes(32).toString("base64");

test("a v1 value from before key ids still opens, as the current or the previous key", () => {
  expect(unseal(sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: OLD_KEY }), "github_app.secrets", SEALED_BY_V1)).toBe("sealed by v1");
  const rotated = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: newKey(), FACTORY_ENCRYPTION_KEY_PREVIOUS: OLD_KEY });
  expect(unseal(rotated, "github_app.secrets", SEALED_BY_V1)).toBe("sealed by v1");
  expect(needsReseal(rotated, SEALED_BY_V1)).toBe(true);
  expect(() => unseal(sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: newKey() }), "github_app.secrets", SEALED_BY_V1)).toThrow();
});

test("a new value names its key and opens only with that key and its purpose", () => {
  const keys = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: newKey() });
  const sealed = seal(keys, "a", "secret");
  expect(sealed).toStartWith(`v2.${keys.current.id}.`);
  expect(sealed).not.toContain("secret");
  expect(needsReseal(keys, sealed)).toBe(false);
  expect(unseal(keys, "a", sealed)).toBe("secret");
  expect(() => unseal(keys, "b", sealed)).toThrow();
  expect(() => unseal(sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: newKey() }), "a", sealed)).toThrow("key id");
});

test("after a rotation the previous key opens old values until they are re-sealed, then is no longer needed", () => {
  const oldKey = newKey();
  const before = seal(sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: oldKey }), "a", "secret");
  const rotated = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: newKey(), FACTORY_ENCRYPTION_KEY_PREVIOUS: oldKey });
  expect(unseal(rotated, "a", before)).toBe("secret");
  expect(needsReseal(rotated, before)).toBe(true);

  const after = seal(rotated, "a", unseal(rotated, "a", before));
  expect(needsReseal(rotated, after)).toBe(false);
  expect(unseal({ current: rotated.current, previous: null }, "a", after)).toBe("secret");
  expect(() => unseal({ current: rotated.current, previous: null }, "a", before)).toThrow("key id");
});

test("a value cut short of its nonce and full tag is refused", () => {
  const keys = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: newKey() });
  const [version, id, payload] = seal(keys, "a", "").split(".");
  const bytes = Buffer.from(payload as string, "base64url");
  expect(bytes.length).toBe(28);
  const truncated = `${version}.${id}.${bytes.subarray(0, 16).toString("base64url")}`;
  expect(() => unseal(keys, "a", truncated)).toThrow("shorter than its nonce and tag");
});

test("keys shorter than 32 characters are refused, naming the variable", () => {
  expect(() => sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: "short" })).toThrow("FACTORY_ENCRYPTION_KEY is not set");
  expect(() => sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: newKey(), FACTORY_ENCRYPTION_KEY_PREVIOUS: "short" })).toThrow("FACTORY_ENCRYPTION_KEY_PREVIOUS");
});

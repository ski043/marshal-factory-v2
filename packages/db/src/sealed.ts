import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

const IV_BYTES = 12;
const TAG_BYTES = 16;

declare const sealingKey: unique symbol;
interface SealingKey {
  readonly [sealingKey]: true;
  readonly id: string;
  readonly bytes: Buffer;
}

/** The key that seals, and the key it replaced, which still opens values not yet re-sealed. */
export interface SealingKeys {
  readonly current: SealingKey;
  readonly previous: SealingKey | null;
}

type KeyName = "FACTORY_ENCRYPTION_KEY" | "FACTORY_ENCRYPTION_KEY_PREVIOUS";

function keyFrom(name: KeyName, value: string | undefined): SealingKey {
  if (!value || value.length < 32) throw new Error(`${name} is not set, or is shorter than 32 characters`);
  const bytes = createHash("sha256").update(value).digest();
  const id = createHash("sha256").update("factory-sealing-key-id\0").update(bytes).digest().subarray(0, 6).toString("base64url");
  return { id, bytes } as SealingKey;
}

export function sealingKeysFrom(env: Readonly<Record<string, string | undefined>>): SealingKeys {
  const current = keyFrom("FACTORY_ENCRYPTION_KEY", env.FACTORY_ENCRYPTION_KEY);
  const previous = env.FACTORY_ENCRYPTION_KEY_PREVIOUS ? keyFrom("FACTORY_ENCRYPTION_KEY_PREVIOUS", env.FACTORY_ENCRYPTION_KEY_PREVIOUS) : null;
  return { current, previous: previous?.id === current.id ? null : previous };
}

/** `v2.<key id>.<base64url(iv | tag | ciphertext)>`, with `purpose` as associated data. */
export function seal(keys: SealingKeys, purpose: string, plaintext: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", keys.current.bytes, iv, { authTagLength: TAG_BYTES }).setAAD(Buffer.from(purpose));
  const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return `v2.${keys.current.id}.${Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url")}`;
}

/** Opens a `v2` value with the key its id names, and a `v1` value (no key id) with whichever key opens it. */
export function unseal(keys: SealingKeys, purpose: string, sealed: string): string {
  const parts = sealed.split(".");
  const candidates = [keys.current, keys.previous].filter((key) => key !== null);
  if (parts[0] === "v2" && parts.length === 3) {
    const key = candidates.find((candidate) => candidate.id === parts[1]);
    if (!key) throw new Error(`sealed with key id ${parts[1]}, which neither FACTORY_ENCRYPTION_KEY nor FACTORY_ENCRYPTION_KEY_PREVIOUS is`);
    return open(key, purpose, parts[2] as string);
  }
  if (parts[0] === "v1" && parts.length === 2) {
    let refused: unknown;
    for (const key of candidates) {
      try {
        return open(key, purpose, parts[1] as string);
      } catch (error) {
        refused = error;
      }
    }
    throw refused;
  }
  throw new Error(`Unknown sealed value format ${parts[0]}`);
}

/** True when the value is not yet sealed with the current key in the current format. */
export function needsReseal(keys: SealingKeys, sealed: string): boolean {
  return !sealed.startsWith(`v2.${keys.current.id}.`);
}

function open(key: SealingKey, purpose: string, encoded: string): string {
  const bytes = Buffer.from(encoded, "base64url");
  if (bytes.length < IV_BYTES + TAG_BYTES) throw new Error("sealed value is shorter than its nonce and tag");
  const decipher = createDecipheriv("aes-256-gcm", key.bytes, bytes.subarray(0, IV_BYTES), { authTagLength: TAG_BYTES }).setAAD(Buffer.from(purpose));
  decipher.setAuthTag(bytes.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
  return Buffer.concat([decipher.update(bytes.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString("utf8");
}

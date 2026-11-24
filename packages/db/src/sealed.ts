import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

const VERSION = "v1";
const IV_BYTES = 12;
const TAG_BYTES = 16;

declare const sealingKey: unique symbol;
export type SealingKey = Buffer & { readonly [sealingKey]: true };

/** FACTORY_ENCRYPTION_KEY, which the Blueprint generates. Hashing accepts any encoding Render picks for it. */
export function sealingKeyFrom(value: string | undefined): SealingKey {
  if (!value || value.length < 32) throw new Error("FACTORY_ENCRYPTION_KEY is not set, or is shorter than 32 characters");
  return createHash("sha256").update(value).digest() as SealingKey;
}

/** AES-256-GCM. The purpose is bound as associated data, so a value sealed for one column can't be opened as another. */
export function seal(key: SealingKey, purpose: string, plaintext: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv).setAAD(Buffer.from(purpose));
  const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return `${VERSION}.${Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url")}`;
}

export function unseal(key: SealingKey, purpose: string, sealed: string): string {
  const [version, encoded] = sealed.split(".");
  if (version !== VERSION || !encoded) throw new Error(`Unknown sealed value format ${version}`);
  const bytes = Buffer.from(encoded, "base64url");
  const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, IV_BYTES)).setAAD(Buffer.from(purpose));
  decipher.setAuthTag(bytes.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
  return Buffer.concat([decipher.update(bytes.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString("utf8");
}

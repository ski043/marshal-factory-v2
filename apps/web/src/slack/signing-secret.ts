const CACHE_MS = 30_000;

let cached: { at: number; secret: Promise<string | null> } | null = null;

/** Every Slack request needs the signing secret, so it is unsealed once in a while, not per request. Another web instance sees a new secret within CACHE_MS. */
export function cachedSigningSecret(read: () => Promise<string | null>, now: number = Date.now()): Promise<string | null> {
  if (cached && now - cached.at < CACHE_MS) return cached.secret;
  const secret = read().catch((error: unknown) => {
    cached = null;
    throw error;
  });
  cached = { at: now, secret };
  return secret;
}

export function forgetSigningSecret(): void {
  cached = null;
}

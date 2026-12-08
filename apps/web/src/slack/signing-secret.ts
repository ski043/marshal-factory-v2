const CACHE_MS = 30_000;

let cached: { at: number; secret: Promise<string | null> } | null = null;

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

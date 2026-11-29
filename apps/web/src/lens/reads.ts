export interface LensReadsOptions {
  now: () => number;
  cacheMs: number;
  concurrent: number;
}

export interface LensReads {
  /** One read in flight per key, its result served again for `cacheMs`, at most `concurrent` reads running in the process. */
  run<T>(key: string, read: () => Promise<T>): Promise<T>;
}

export function lensReads({ now, cacheMs, concurrent }: LensReadsOptions): LensReads {
  const inFlight = new Map<string, Promise<unknown>>();
  const cached = new Map<string, { at: number; value: unknown }>();
  const waiting: (() => void)[] = [];
  let running = 0;

  async function slot<T>(read: () => Promise<T>): Promise<T> {
    if (running >= concurrent) await new Promise<void>((resolve) => waiting.push(resolve));
    running++;
    try {
      return await read();
    } finally {
      running--;
      waiting.shift()?.();
    }
  }

  return {
    run<T>(key: string, read: () => Promise<T>): Promise<T> {
      const hit = cached.get(key);
      if (hit && now() - hit.at <= cacheMs) return Promise.resolve(hit.value as T);
      const pending = inFlight.get(key);
      if (pending) return pending as Promise<T>;
      const started = slot(read)
        .then((value) => {
          for (const [stale, entry] of cached) if (now() - entry.at > cacheMs) cached.delete(stale);
          cached.set(key, { at: now(), value });
          return value;
        })
        .finally(() => inFlight.delete(key));
      inFlight.set(key, started);
      return started;
    },
  };
}

export type Status = "ok" | "error";

export interface Health {
  db: Status;
}

export type Checks = Record<keyof Health, () => Promise<unknown>>;

export interface HealthReport {
  status: 200 | 503;
  health: Health;
}

const CHECK_TIMEOUT_MS = 2_000;

export async function checkHealth(checks: Checks, timeoutMs = CHECK_TIMEOUT_MS): Promise<HealthReport> {
  const db = await probe("db", checks.db, timeoutMs);
  return { status: db === "ok" ? 200 : 503, health: { db } };
}

export const HEALTH_CACHE_MS = 5_000;

/** The endpoint is public, so callers within `ttlMs` of a probe's start share its answer instead of each reaching the database. */
export function cachedHealth(check: () => Promise<HealthReport>, ttlMs = HEALTH_CACHE_MS, now = Date.now): () => Promise<HealthReport> {
  let last: { at: number; report: Promise<HealthReport> } | undefined;
  return () => {
    if (!last || now() - last.at >= ttlMs) last = { at: now(), report: check() };
    return last.report;
  };
}

async function probe(dependency: keyof Health, check: () => Promise<unknown>, timeoutMs: number): Promise<Status> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${timeoutMs} ms`)), timeoutMs);
  });
  try {
    await Promise.race([check(), timeout]);
    return "ok";
  } catch (error) {
    console.error(JSON.stringify({ level: "warn", msg: "health check failed", dependency, error: error instanceof Error ? error.message : String(error) }));
    return "error";
  } finally {
    clearTimeout(timer);
  }
}

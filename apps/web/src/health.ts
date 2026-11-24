export type Status = "ok" | "error";

export interface Health {
  db: Status;
  kv: Status;
}

export type Checks = Record<keyof Health, () => Promise<unknown>>;

export interface HealthReport {
  status: 200 | 503;
  health: Health;
}

const CHECK_TIMEOUT_MS = 2_000;

export async function checkHealth(checks: Checks, timeoutMs = CHECK_TIMEOUT_MS): Promise<HealthReport> {
  const [db, kv] = await Promise.all([probe("db", checks.db, timeoutMs), probe("kv", checks.kv, timeoutMs)]);
  return { status: db === "ok" && kv === "ok" ? 200 : 503, health: { db, kv } };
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

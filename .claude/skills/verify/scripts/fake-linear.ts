import { RepoFullName } from "@factory/core";
import { createDatabase, seedRepo } from "@factory/db";
import { FakeLinear } from "@factory/testing";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "../../../..");

function runEnv(): Record<string, string> {
  const file = join(process.env.VERIFY_RUN_DIR ?? join(REPO_ROOT, ".verify/current"), "env");
  if (!existsSync(file)) throw new Error(`no run env at ${file}. Start one with .claude/skills/verify/scripts/up.sh`);
  return Object.fromEntries([...readFileSync(file, "utf8").matchAll(/^([A-Z_]+)=(.*)$/gm)].map((m) => [m[1]!, m[2]!]));
}

export interface ServedLinear {
  fake: FakeLinear;
  /** Posts a signed delivery to the run's dashboard, as Linear would. */
  deliver: (payload: Record<string, unknown>, delivery?: string) => Promise<Response>;
  stop: () => Promise<void>;
}

/** Serves a FakeLinear where the run's local workflow server sends Linear GraphQL calls (FACTORY_LOCAL_LINEAR_API_URL). */
export async function serveFakeLinear(apiKey: string): Promise<ServedLinear> {
  const env = runEnv();
  const base = env.FACTORY_LOCAL_LINEAR_API_URL;
  if (!base) throw new Error("the run has no FACTORY_LOCAL_LINEAR_API_URL; restart it with this checkout's up.sh");
  const fake = new FakeLinear(apiKey);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: Number(new URL(base).port),
    async fetch(request) {
      return fake.fetch(request.url, { method: request.method, headers: request.headers, body: await request.text() });
    },
  });
  const deliver = async (payload: Record<string, unknown>, delivery?: string) => {
    const { headers, body } = fake.sign(payload, delivery);
    return fetch(new URL("/api/linear/webhook", env.VERIFY_BASE_URL), { method: "POST", headers, body });
  };
  return { fake, deliver, stop: () => server.stop(true) };
}

export async function seedEnabledRepo(fullName: string): Promise<void> {
  const database = createDatabase(runEnv().DATABASE_URL ?? "", 1);
  try {
    await seedRepo(database.db, RepoFullName.parse(fullName));
  } finally {
    await database.end();
  }
}

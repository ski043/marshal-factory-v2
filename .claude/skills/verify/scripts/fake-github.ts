import { createDatabase, saveGitHubApp, schema, sealingKeysFrom } from "@factory/db";
import { FakeGitHub } from "@factory/testing";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "../../../..");

function runEnv(): Record<string, string> {
  const file = join(process.env.VERIFY_RUN_DIR ?? join(REPO_ROOT, ".verify/current"), "env");
  if (!existsSync(file)) throw new Error(`no run env at ${file}. Start one with .claude/skills/verify/scripts/up.sh`);
  return Object.fromEntries([...readFileSync(file, "utf8").matchAll(/^([A-Z_]+)=(.*)$/gm)].map((m) => [m[1]!, m[2]!]));
}

export interface ServedGitHub {
  github: FakeGitHub;
  webhookSecret: string;
  stop: () => Promise<void>;
}

/**
 * Serves a FakeGitHub where the run's dashboard sends GitHub calls (FACTORY_LOCAL_GITHUB_API_URL), and stores it as the factory's
 * GitHub App with a known webhook secret. A stored App from an earlier invocation is replaced, because its key belongs to a fake
 * that no longer runs.
 */
export async function serveFakeGitHub(repos: Record<string, { installation: number; private?: boolean; files?: Record<string, string> }>): Promise<ServedGitHub> {
  const env = runEnv();
  const base = env.FACTORY_LOCAL_GITHUB_API_URL;
  if (!base) throw new Error("the run has no FACTORY_LOCAL_GITHUB_API_URL; restart it with this checkout's up.sh");
  const github = new FakeGitHub();
  for (const [name, repo] of Object.entries(repos)) {
    github.installations.set(name, repo.installation);
    if (repo.files) github.seedRepo(name, repo.files, repo.installation);
    if (repo.private) github.privateRepos.add(name);
  }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: Number(new URL(base).port),
    async fetch(request) {
      const url = new URL(request.url);
      const body = await request.text();
      return github.fetch(`https://api.github.com${url.pathname}${url.search}`, { method: request.method, headers: request.headers, ...(body ? { body } : {}) });
    },
  });

  const webhookSecret = `verify-webhook-${crypto.randomUUID()}`;
  const database = createDatabase(env.DATABASE_URL ?? "", 1);
  try {
    await database.db.delete(schema.githubApp);
    const app = { appId: Number(github.appId), slug: github.slug, htmlUrl: `https://github.com/apps/${github.slug}`, ownerLogin: "octocat", clientId: "Iv1.verify" };
    await saveGitHubApp(database.db, sealingKeysFrom(env), app, { clientSecret: "verify-client-secret", webhookSecret, privateKey: github.privateKey });
  } finally {
    await database.end();
  }
  return { github, webhookSecret, stop: () => server.stop(true) };
}

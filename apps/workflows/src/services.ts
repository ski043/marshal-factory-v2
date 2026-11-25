import type { RepoFullName } from "@factory/core";
import { createDatabase, type Database, type Db, gitHubAppCredentials, sealingKeysFrom } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { cloneAccess, gitHubApp, GitHubError, pullRequests } from "@factory/github";
import { baseProvision, renderSandboxApi, renderTasks, resolveSandboxGroupId, resolveWorkspaceId, SandboxClient, workflowSlug } from "@factory/sandbox";
import type { PrDeps } from "./pr/open-pr";
import type { CrashHook } from "./turn/crash";
import { type RepoAccess, TURN_TIMINGS, type TurnDeps, type WorkspaceSource } from "./turn/deps";

type Env = Record<string, string | undefined>;

export const JOB_EGRESS = { type: "allow-list", hosts: ["api.anthropic.com", "registry.npmjs.org", "github.com", "codeload.github.com"] } as const;

const required = (env: Env, ...names: string[]) => {
  const missing = names.filter((name) => !env[name]);
  if (missing.length) throw new Error(`the Workflow service needs ${missing.join(", ")} in its environment`);
};

const log = (msg: string, fields: Record<string, unknown> = {}) => console.error(JSON.stringify({ level: "info", component: "turn", msg, ...fields }));

/** This service deploys apart from web, whose preDeploy migrates, so a task brings the schema up to its own code before it reads anything. */
async function openDatabase(url: string, poolSize: number): Promise<Database> {
  await migrate(url);
  return createDatabase(url, poolSize);
}

export async function repoAccess(db: Db, env: Env, repo: RepoFullName): Promise<RepoAccess> {
  const credentials = await gitHubAppCredentials(db, sealingKeysFrom(env));
  if (!credentials) return { kind: "blocked", outcome: "failed_no_github_app" };
  try {
    const { cloneUrl, token } = await cloneAccess(gitHubApp(credentials), repo);
    return { kind: "granted", cloneUrl, token };
  } catch (error) {
    if (error instanceof GitHubError && error.status === 404) return { kind: "blocked", outcome: "failed_github_not_installed" };
    throw error;
  }
}

export interface RunOptions {
  crash: CrashHook;
  workspace?: WorkspaceSource["mode"];
}

export async function withTurnDeps<T>({ crash, workspace = "clone" }: RunOptions, run: (deps: TurnDeps) => Promise<T>, env: Env = process.env): Promise<T> {
  required(env, "DATABASE_URL", "RENDER_API_KEY", "ANTHROPIC_API_KEY");
  const apiKey = env.RENDER_API_KEY as string;
  const sandboxes = new SandboxClient(renderSandboxApi(apiKey, await resolveWorkspaceId(apiKey, env.RENDER_WORKSPACE_ID)));
  const database = await openDatabase(env.DATABASE_URL as string, 3);
  try {
    return await run({
      db: database.db,
      sandboxes,
      groupId: await resolveSandboxGroupId(sandboxes, env.RENDER_SANDBOX_GROUP_ID),
      provisionHash: baseProvision().hash,
      tasks: renderTasks(apiKey, await workflowSlug(apiKey, env)),
      networkPolicy: JOB_EGRESS,
      sandboxEnv: { ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY as string },
      driver: {},
      workspace: { rootInSandbox: "/workspace", user: "runner" },
      source: workspace === "clone" ? { mode: "clone", access: (repo) => repoAccess(database.db, env, repo) } : { mode: "scratch" },
      crash,
      clock: () => new Date(),
      timings: TURN_TIMINGS,
      log,
    });
  } finally {
    await database.end();
  }
}

export async function withPrDeps<T>(run: (deps: PrDeps) => Promise<T>, env: Env = process.env): Promise<T> {
  required(env, "DATABASE_URL", "RENDER_API_KEY");
  const apiKey = env.RENDER_API_KEY as string;
  const database = await openDatabase(env.DATABASE_URL as string, 2);
  try {
    return await run({
      db: database.db,
      sandboxes: new SandboxClient(renderSandboxApi(apiKey, await resolveWorkspaceId(apiKey, env.RENDER_WORKSPACE_ID))),
      driver: {},
      async pullRequests() {
        const credentials = await gitHubAppCredentials(database.db, sealingKeysFrom(env));
        return credentials ? pullRequests(gitHubApp(credentials)) : null;
      },
      crash: () => {},
      log: (msg, fields = {}) => console.error(JSON.stringify({ level: "info", component: "pr", msg, ...fields })),
    });
  } finally {
    await database.end();
  }
}

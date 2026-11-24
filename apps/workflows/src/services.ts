import { createDatabase, type Database } from "@factory/db";
import { baseProvision, renderSandboxApi, renderTasks, resolveSandboxGroupId, resolveWorkspaceId, SandboxClient, workflowSlug } from "@factory/sandbox";
import type { CrashHook } from "./turn/crash";
import { TURN_TIMINGS, type TurnDeps } from "./turn/deps";

type Env = Record<string, string | undefined>;

export const JOB_EGRESS = { type: "allow-list", hosts: ["api.anthropic.com", "registry.npmjs.org", "github.com", "codeload.github.com"] } as const;

const required = (env: Env, ...names: string[]) => {
  const missing = names.filter((name) => !env[name]);
  if (missing.length) throw new Error(`the Workflow service needs ${missing.join(", ")} in its environment`);
};

const log = (msg: string, fields: Record<string, unknown> = {}) => console.error(JSON.stringify({ level: "info", component: "turn", msg, ...fields }));

export async function withTurnDeps<T>(crash: CrashHook, run: (deps: TurnDeps) => Promise<T>, env: Env = process.env): Promise<T> {
  required(env, "DATABASE_URL", "RENDER_API_KEY", "ANTHROPIC_API_KEY");
  const apiKey = env.RENDER_API_KEY as string;
  const sandboxes = new SandboxClient(renderSandboxApi(apiKey, await resolveWorkspaceId(apiKey, env.RENDER_WORKSPACE_ID)));
  const database: Database = createDatabase(env.DATABASE_URL as string, 3);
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
      crash,
      clock: () => new Date(),
      timings: TURN_TIMINGS,
      log,
    });
  } finally {
    await database.end();
  }
}

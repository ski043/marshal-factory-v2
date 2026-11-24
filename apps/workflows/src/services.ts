import type { RunStatus, TaskName, TaskStarter } from "@factory/core";
import { createDatabase, type Database } from "@factory/db";
import { baseProvision, renderSandboxApi, resolveSandboxGroupId, resolveWorkspaceId, SandboxClient } from "@factory/sandbox";
import { Render } from "@renderinc/sdk";
import { z } from "zod";
import { type CrashHook, noCrash } from "./turn/crash";
import { TURN_TIMINGS, type TurnDeps } from "./turn/deps";

type Env = Record<string, string | undefined>;

export const JOB_EGRESS = { type: "allow-list", hosts: ["api.anthropic.com", "registry.npmjs.org", "github.com", "codeload.github.com"] } as const;

const RUN_STATUS: Readonly<Record<string, RunStatus>> = {
  pending: "pending",
  running: "running",
  paused: "running",
  suspended: "running",
  sleeping: "running",
  completed: "succeeded",
  succeeded: "succeeded",
  failed: "failed",
  canceled: "canceled",
};

const Workflows = z.array(z.object({ workflow: z.object({ name: z.string(), slug: z.string() }) }));

async function workflowSlug(apiKey: string, env: Env): Promise<string> {
  if (env.FACTORY_WORKFLOW_SLUG) return env.FACTORY_WORKFLOW_SLUG;
  const name = env.FACTORY_WORKFLOW_NAME ?? "factory-workflows";
  const response = await fetch("https://api.render.com/v1/workflows?limit=100", { headers: { authorization: `Bearer ${apiKey}`, accept: "application/json" } });
  if (!response.ok) throw new Error(`GET /v1/workflows returned ${response.status}`);
  const found = Workflows.parse(await response.json()).filter((entry) => entry.workflow.name === name);
  if (found.length !== 1 || !found[0]) throw new Error(`${found.length} workflows are named ${name}; set FACTORY_WORKFLOW_SLUG`);
  return found[0].workflow.slug;
}

export function renderTasks(apiKey: string, slug: string): TaskStarter {
  const workflows = new Render({ token: apiKey }).workflows;
  return {
    async start(task: TaskName, args: unknown[], idempotencyKey: string) {
      const run = await workflows.startTask(`${slug}/${task}`, args, { idempotencyKey });
      return { runId: run.taskRunId };
    },
    async status(runId) {
      return RUN_STATUS[(await workflows.getTaskRun(runId)).status] ?? "unknown";
    },
  };
}

const required = (env: Env, ...names: string[]) => {
  const missing = names.filter((name) => !env[name]);
  if (missing.length) throw new Error(`the Workflow service needs ${missing.join(", ")} in its environment`);
};

const log = (msg: string, fields: Record<string, unknown> = {}) => console.error(JSON.stringify({ level: "info", component: "turn", msg, ...fields }));

/** Builds the deps for one task run and closes its pool when the run ends. */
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
      workspace: { root: "/workspace", user: "runner" },
      crash: crash ?? noCrash,
      clock: () => new Date(),
      timings: TURN_TIMINGS,
      log,
    });
  } finally {
    await database.end();
  }
}

import type { RunStatus, TaskName, TaskStarter } from "@factory/core";
import { Render } from "@renderinc/sdk";
import { statusOf } from "./api";
import { z } from "zod";
import { withTimeout } from "./client";

const TASK_CALL_TIMEOUT_MS = 20_000;

type Env = Record<string, string | undefined>;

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

const OVER: ReadonlySet<RunStatus> = new Set(["succeeded", "failed", "canceled"]);
/** What Render may answer for a run that already ended; the run's status then says whether it did. */
const REFUSED_CANCEL: ReadonlySet<number> = new Set([400, 409, 422]);

const Workflows = z.array(z.object({ workflow: z.object({ name: z.string(), slug: z.string() }) }));

/** A Blueprint gives the Workflow service a slug with a random suffix, so it is looked up by the service's name. */
/** The dashboard reaches a local `render workflows dev` server only off Render, where Render's own `RENDER` variable is unset. */
export const localWorkflowsRequested = (env: Env): boolean => !env.RENDER && env.RENDER_USE_LOCAL_DEV === "true";

export async function workflowSlug(apiKey: string, env: Env, fetchFn: typeof fetch = fetch): Promise<string> {
  if (env.FACTORY_WORKFLOW_SLUG) return env.FACTORY_WORKFLOW_SLUG;
  const name = env.FACTORY_WORKFLOW_NAME ?? "factory-workflows";
  const response = await fetchFn("https://api.render.com/v1/workflows?limit=100", { headers: { authorization: `Bearer ${apiKey}`, accept: "application/json" } });
  if (!response.ok) throw new Error(`GET /v1/workflows returned ${response.status}`);
  const found = Workflows.parse(await response.json()).filter((entry) => entry.workflow.name === name);
  if (found.length !== 1 || !found[0]) throw new Error(`${found.length} workflows are named ${name}; set FACTORY_WORKFLOW_SLUG`);
  return found[0].workflow.slug;
}

/** An explicit `useLocalDev` keeps the SDK from reading RENDER_USE_LOCAL_DEV itself. */
export function renderTasks(apiKey: string, slug: string, { localDev = false }: { localDev?: boolean } = {}): TaskStarter {
  const workflows = new Render({ token: apiKey, useLocalDev: localDev }).workflows;
  return {
    async start(task: TaskName, args: unknown[], idempotencyKey: string) {
      const run = await withTimeout(workflows.startTask(`${slug}/${task}`, args, { idempotencyKey }), TASK_CALL_TIMEOUT_MS);
      return { runId: run.taskRunId };
    },
    async status(runId) {
      return RUN_STATUS[(await withTimeout(workflows.getTaskRun(runId), TASK_CALL_TIMEOUT_MS)).status] ?? "unknown";
    },
    async cancel(runId) {
      try {
        await withTimeout(workflows.cancelTaskRun(runId), TASK_CALL_TIMEOUT_MS);
        return "canceled";
      } catch (error) {
        const status = statusOf(error);
        if (status === 404) return "not_found";
        if (status === undefined || !REFUSED_CANCEL.has(status)) throw error;
        const run = RUN_STATUS[(await withTimeout(workflows.getTaskRun(runId), TASK_CALL_TIMEOUT_MS)).status] ?? "unknown";
        if (OVER.has(run)) return "over";
        throw error;
      }
    },
  };
}

import { SandboxGroupId } from "@factory/core";
import { Render } from "@renderinc/sdk";
import { z } from "zod";
import type { SandboxApi } from "./api";
import type { SandboxClient } from "./client";

export const WorkspaceId = z.string().regex(/^tea-[a-z0-9]+$/, "expected tea-…").brand<"WorkspaceId">();
export type WorkspaceId = z.infer<typeof WorkspaceId>;

const Owners = z.array(z.object({ owner: z.object({ id: z.string() }) }));

export function renderSandboxApi(apiKey: string, workspaceId: WorkspaceId): SandboxApi {
  return new Render({ token: apiKey, ownerId: workspaceId, useLocalDev: false }).sandboxes;
}

export async function resolveWorkspaceId(apiKey: string, configured: string | undefined, fetchFn: typeof fetch = fetch): Promise<WorkspaceId> {
  if (configured) return WorkspaceId.parse(configured);
  const response = await fetchFn("https://api.render.com/v1/owners?limit=20", { headers: { authorization: `Bearer ${apiKey}`, accept: "application/json" } });
  if (!response.ok) throw new Error(`GET /v1/owners returned ${response.status}; check RENDER_API_KEY`);
  const workspaces = Owners.parse(await response.json()).filter((entry) => WorkspaceId.safeParse(entry.owner.id).success);
  const only = workspaces[0];
  if (workspaces.length !== 1 || !only) {
    throw new Error(`RENDER_API_KEY reaches ${workspaces.length} workspaces; set RENDER_WORKSPACE_ID to the tea-… id sandboxes belong to`);
  }
  return WorkspaceId.parse(only.owner.id);
}

export async function resolveSandboxGroupId(sandboxes: SandboxClient, configured: string | undefined): Promise<SandboxGroupId> {
  return configured ? SandboxGroupId.parse(configured) : sandboxes.defaultGroupId();
}

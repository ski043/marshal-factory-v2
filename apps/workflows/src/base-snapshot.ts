import { baseSnapshotStore, createDatabase } from "@factory/db";
import { buildBaseSnapshot, renderSandboxApi, resolveSandboxGroupId, resolveWorkspaceId, SandboxClient } from "@factory/sandbox";

type Env = Record<string, string | undefined>;

export async function runBuildBaseSnapshot(owner: string, env: Env = process.env) {
  const { RENDER_API_KEY: apiKey, DATABASE_URL: databaseUrl } = env;
  if (!apiKey || !databaseUrl) {
    const missing = [apiKey ? null : "RENDER_API_KEY", databaseUrl ? null : "DATABASE_URL"].filter((name) => name !== null);
    throw new Error(`buildBaseSnapshot needs ${missing.join(" and ")} in the environment`);
  }
  const workspaceId = await resolveWorkspaceId(apiKey, env.RENDER_WORKSPACE_ID);
  const sandboxes = new SandboxClient(renderSandboxApi(apiKey, workspaceId));
  const groupId = await resolveSandboxGroupId(sandboxes, env.RENDER_SANDBOX_GROUP_ID);
  const database = createDatabase(databaseUrl, 2);
  try {
    const result = await buildBaseSnapshot({ sandboxes, store: baseSnapshotStore(database), groupId, owner });
    const { id, provisionHash, snapshotId, sandboxGroupId } = result.snapshot;
    return { outcome: result.outcome, buildId: id, provisionHash, snapshotId, sandboxGroupId, ...(result.outcome === "built" ? { versions: result.versions } : {}) };
  } finally {
    await database.end();
  }
}

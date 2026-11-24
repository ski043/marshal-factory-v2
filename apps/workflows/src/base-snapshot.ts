import { baseSnapshotStore, createDatabase } from "@factory/db";
import { buildBaseSnapshot, renderSandboxApi, resolveWorkspaceId, SandboxClient } from "@factory/sandbox";

type Env = Record<string, string | undefined>;

/** The `buildBaseSnapshot` task: build the base snapshot for the current provision script, or return the ready one. */
export async function runBuildBaseSnapshot(env: Env = process.env) {
  const { RENDER_API_KEY: apiKey, DATABASE_URL: databaseUrl } = env;
  if (!apiKey || !databaseUrl) {
    const missing = [apiKey ? null : "RENDER_API_KEY", databaseUrl ? null : "DATABASE_URL"].filter((name) => name !== null);
    throw new Error(`buildBaseSnapshot needs ${missing.join(" and ")} in the environment`);
  }
  const workspaceId = await resolveWorkspaceId(apiKey, env.RENDER_WORKSPACE_ID);
  const database = createDatabase(databaseUrl, 2);
  try {
    const result = await buildBaseSnapshot({ sandboxes: new SandboxClient(renderSandboxApi(apiKey, workspaceId)), store: baseSnapshotStore(database.db) });
    const { id, provisionHash, snapshotId, sandboxGroupId } = result.snapshot;
    return { outcome: result.outcome, buildId: id, provisionHash, snapshotId, sandboxGroupId, ...(result.outcome === "built" ? { versions: result.versions } : {}) };
  } finally {
    await database.end();
  }
}

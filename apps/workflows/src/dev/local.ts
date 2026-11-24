// The Workflow service for local dashboard work: `render workflows dev -- "bun apps/workflows/src/dev/local.ts"`.
// runTurn runs the real task code against DATABASE_URL, with the sandbox and the agent replaced by
// LocalSandboxApi and the recorded ACP fixture, so a local turn costs nothing and needs no Render account.
import { SandboxGroupId, SandboxId, SnapshotId, TurnId } from "@factory/core";
import { createDatabase, markBaseSnapshotReady, readyBaseSnapshot, recordBuilderSandbox, reserveBaseSnapshotBuild, reviveTurn } from "@factory/db";
import { loadDriverBundle } from "@factory/driver/host";
import { baseProvision, renderTasks, type SandboxApi, SandboxClient } from "@factory/sandbox";
import { FAKE_ACP_AGENT, LocalSandboxApi } from "@factory/testing";
import { task } from "@renderinc/sdk/workflows";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { noCrash } from "../turn/crash";
import { TURN_TIMINGS, type TurnDeps } from "../turn/deps";
import { runTurn } from "../turn/run-turn";

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const FIXTURE = process.env.FACTORY_LOCAL_FIXTURE ?? `${REPO_ROOT}packages/testing/fixtures/acp/claude-0.110.1-turn.acp.jsonl`;
const DELAY_MS = Number(process.env.FACTORY_LOCAL_AGENT_DELAY_MS ?? 400);
const GROUP = SandboxGroupId.parse("sbg-local000000000000000");
const DRIVER_DIST = process.env.FACTORY_LOCAL_DRIVER_DIST ?? `${REPO_ROOT}packages/driver/dist`;

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("set DATABASE_URL to the local database");

async function withLocalDeps<T>(run: (deps: TurnDeps) => Promise<T>): Promise<T> {
  const database = createDatabase(databaseUrl as string, 3);
  const api = new LocalSandboxApi();
  mkdirSync(`${api.root}/workspace`, { recursive: true });
  try {
    const hash = baseProvision().hash;
    if (!(await readyBaseSnapshot(database.db, hash, GROUP))) {
      const build = await reserveBaseSnapshotBuild(database.db, hash);
      await recordBuilderSandbox(database.db, build, { id: SandboxId.parse("sbx-localbuilder"), groupId: GROUP });
      await markBaseSnapshotReady(database.db, build, SnapshotId.parse("snp-local"));
    }
    return await run({
      db: database.db,
      sandboxes: new SandboxClient(api as unknown as SandboxApi, { pollMs: 50 }),
      groupId: GROUP,
      provisionHash: hash,
      tasks: renderTasks("local-dev", process.env.FACTORY_WORKFLOW_SLUG ?? "local"),
      networkPolicy: { type: "allow-all" },
      sandboxEnv: {
        FACTORY_AGENT_COMMAND: JSON.stringify(["bash", "-c", `FAKE_ACP_DELAY_MS=${DELAY_MS} exec bun '${FAKE_ACP_AGENT}' '${FIXTURE}'`]),
        FACTORY_AGENT_USER: "",
        FACTORY_WORKSPACE_ROOT: `${api.root}/workspace`,
      },
      driver: { bundle: loadDriverBundle(DRIVER_DIST), root: `${api.root}/factory` },
      workspace: { rootInSandbox: `${api.root}/workspace`, user: null },
      crash: noCrash,
      clock: () => new Date(),
      timings: TURN_TIMINGS,
      log: (msg, fields = {}) => console.error(JSON.stringify({ level: "info", component: "turn", msg, ...fields })),
    });
  } finally {
    api.dispose();
    await database.end();
  }
}

task({ name: "runTurn", plan: "starter" }, (ctx, turnId: string) => withLocalDeps((deps) => runTurn(deps, TurnId.parse(turnId), ctx.metadata.taskRunId ?? "local")));

task({ name: "reviveTurn", plan: "starter" }, (_ctx, turnId: string) => withLocalDeps((deps) => reviveTurn(deps.db, deps.tasks, TurnId.parse(turnId))));

task({ name: "openPr", plan: "starter" }, () => ({ skipped: "step 7" }));

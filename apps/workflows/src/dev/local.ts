import { SandboxGroupId, SandboxId, SnapshotId, TurnId } from "@factory/core";
import { createDatabase, lockBaseSnapshotBuilds, markBaseSnapshotReady, readyBaseSnapshot, recordBuilderSandbox, reviveTurn, beginTaskAttempt, llmTurnToken, sealingKeyFrom } from "@factory/db";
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

/** The fake agent never calls the model, so a local key is enough to mint well-formed tokens. */
const LLM_KEY = process.env.FACTORY_ENCRYPTION_KEY ?? "local-dev-key-local-dev-key-local";
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("set DATABASE_URL to the local database");

async function withLocalDeps<T>(run: (deps: TurnDeps) => Promise<T>): Promise<T> {
  const database = createDatabase(databaseUrl as string, 3);
  const api = new LocalSandboxApi();
  mkdirSync(`${api.root}/workspace`, { recursive: true });
  try {
    const hash = baseProvision().hash;
    if (!(await readyBaseSnapshot(database.db, hash, GROUP))) {
      const lock = await lockBaseSnapshotBuilds(database, hash, GROUP);
      const { id: build } = await lock.reserve();
      await lock.release();
      await recordBuilderSandbox(database.db, build, { id: SandboxId.parse("sbx-localbuilder"), groupId: GROUP });
      await markBaseSnapshotReady(database.db, build, SnapshotId.parse("snp-local"));
    }
    return await run({
      db: database.db,
      sandboxes: new SandboxClient(api as unknown as SandboxApi, { pollMs: 50 }),
      groupId: GROUP,
      provisionHash: hash,
      tasks: renderTasks("local-dev", process.env.FACTORY_WORKFLOW_SLUG ?? "local", { localDev: true }),
      networkPolicy: { type: "allow-all" },
      sandboxEnv: {
        FACTORY_AGENT_COMMAND: JSON.stringify(["bash", "-c", `FAKE_ACP_DELAY_MS=${DELAY_MS} exec bun '${FAKE_ACP_AGENT}' '${FIXTURE}'`]),
        FACTORY_AGENT_USER: "",
        FACTORY_WORKSPACE_ROOT: `${api.root}/workspace`,
      },
      llm: { baseUrl: process.env.FACTORY_LLM_URL ?? "http://127.0.0.1:3000/api/llm", tokenFor: (turn) => llmTurnToken(sealingKeyFrom(LLM_KEY), turn), settleMs: 0 },
      driver: { bundle: loadDriverBundle(DRIVER_DIST), root: `${api.root}/factory` },
      workspace: { rootInSandbox: `${api.root}/workspace`, user: null },
      source: { mode: "scratch" },
      crash: noCrash,
      keepSandbox: true,
      clock: () => new Date(),
      timings: TURN_TIMINGS,
      log: (msg, fields = {}) => console.error(JSON.stringify({ level: "info", component: "turn", msg, ...fields })),
    });
  } finally {
    api.dispose();
    await database.end();
  }
}

task({ name: "runTurn", plan: "starter" }, (ctx, turnId: string) => withLocalDeps(async (deps) => runTurn(deps, TurnId.parse(turnId), await beginTaskAttempt(deps.db, "runTurn", ctx.metadata.taskRunId))));

task({ name: "reviveTurn", plan: "starter" }, (_ctx, turnId: string) => withLocalDeps((deps) => reviveTurn(deps.db, deps.tasks, TurnId.parse(turnId))));

task({ name: "openPr", plan: "starter" }, () => ({ skipped: "step 7" }));

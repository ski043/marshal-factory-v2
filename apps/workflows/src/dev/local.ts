import { maxRunningJobs, SandboxGroupId, TurnId } from "@factory/core";
import { baseSnapshotStore, createDatabase, reviveTurn, beginTaskAttempt, llmTurnToken, sealingKeysFrom } from "@factory/db";
import { loadDriverBundle } from "@factory/driver/host";
import { baseProvision, renderTasks, type SandboxApi, SandboxClient } from "@factory/sandbox";
import { FAKE_ACP_AGENT, LocalSandboxApi } from "@factory/testing";
import { task } from "@renderinc/sdk/workflows";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { noCrash } from "../turn/crash";
import { seedReadyBaseSnapshot } from "./seed-base-snapshot";
import { TURN_TIMINGS, type TurnDeps } from "../turn/deps";
import { runTurn } from "../turn/run-turn";
import { connectionStore } from "../services";

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const FIXTURE = process.env.FACTORY_LOCAL_FIXTURE ?? `${REPO_ROOT}packages/testing/fixtures/acp/claude-0.110.1-turn.acp.jsonl`;
const DELAY_MS = Number(process.env.FACTORY_LOCAL_AGENT_DELAY_MS ?? 400);
const GROUP = SandboxGroupId.parse("sbg-local000000000000000");
const DRIVER_DIST = process.env.FACTORY_LOCAL_DRIVER_DIST ?? `${REPO_ROOT}packages/driver/dist`;

const DEV_ONLY_LLM_KEY = process.env.FACTORY_ENCRYPTION_KEY ?? "local-dev-key-local-dev-key-local";
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("set DATABASE_URL to the local database");

async function withLocalDeps<T>(run: (deps: TurnDeps) => Promise<T>): Promise<T> {
  const database = createDatabase(databaseUrl as string, 3);
  const api = new LocalSandboxApi();
  mkdirSync(`${api.root}/workspace`, { recursive: true });
  try {
    const hash = baseProvision().hash;
    if (!(await baseSnapshotStore(database).findReady(hash, GROUP))) await seedReadyBaseSnapshot(database, hash, GROUP, "snp-local");
    return await run({
      db: database.db,
      sandboxes: new SandboxClient(api as unknown as SandboxApi, { pollMs: 50 }),
      groupId: GROUP,
      provisionHash: hash,
      tasks: renderTasks("local-dev", process.env.FACTORY_WORKFLOW_SLUG ?? "local", { localDev: true }),
      maxRunning: maxRunningJobs(process.env),
      networkPolicy: { type: "allow-all" },
      sandboxEnv: {
        FACTORY_AGENT_COMMAND: JSON.stringify(["bash", "-c", `FAKE_ACP_DELAY_MS=${DELAY_MS} exec bun '${FAKE_ACP_AGENT}' '${FIXTURE}'`]),
        FACTORY_AGENT_USER: "",
        FACTORY_WORKSPACE_ROOT: `${api.root}/workspace`,
        FACTORY_CREDS_ROOT: `${api.root}/factory/creds`,
      },
      llm: { baseUrl: process.env.FACTORY_LLM_URL ?? "http://127.0.0.1:3000/api/llm", tokenFor: (turn) => llmTurnToken(sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: DEV_ONLY_LLM_KEY }), turn), openCallWaitMs: 0 },
      connections: connectionStore(database.db, sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: DEV_ONLY_LLM_KEY })),
      driver: { bundle: loadDriverBundle(DRIVER_DIST), root: `${api.root}/factory`, credsRoot: `${api.root}/factory/creds` },
      workspace: { rootInSandbox: `${api.root}/workspace`, user: null },
      source: { mode: "scratch" },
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

task({ name: "runTurn", plan: "starter" }, (ctx, turnId: string) => withLocalDeps(async (deps) => runTurn(deps, TurnId.parse(turnId), await beginTaskAttempt(deps.db, "runTurn", ctx.metadata.taskRunId))));

task({ name: "reviveTurn", plan: "starter" }, (_ctx, turnId: string) => withLocalDeps((deps) => reviveTurn(deps.db, deps.tasks, TurnId.parse(turnId))));

task({ name: "openPr", plan: "starter" }, () => ({ skipped: "step 7" }));

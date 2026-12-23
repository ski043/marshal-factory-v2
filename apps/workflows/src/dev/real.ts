import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { RETRY, retentionPolicy, SandboxGroupId, TASK_TIMEOUT_SECONDS, TurnId } from "@factory/core";
import {
  baseSnapshotStore,
  beginTaskAttempt,
  createDatabase,
  gitHubAppCredentials,
  llmTurnToken,
  loadSettings,
  revivePr,
  reviveTurn,
  sealingKeysFrom,
  unsealRepoSecrets,
} from "@factory/db";
import { gitHubApp, pullRequests } from "@factory/github";
import { baseProvision, localSandboxRoot, PodmanSandboxApi, renderTasks, SandboxClient } from "@factory/sandbox";
import { linearEndpoint } from "@factory/sources/link";
import { task } from "@renderinc/sdk/workflows";
import { z } from "zod";
import { noCommandCrash } from "../command/crash";
import { RunChecksInput, runChecks } from "../checks/run-checks";
import { RunCommandInput, runCommand } from "../command/run-command";
import { ConnectLoginInput, connectLogin } from "../connect/login";
import { AdvanceInput, advanceJob } from "../job/advance-job";
import { noJobCrash } from "../job/crash";
import { ConfigureWebhookInput, configureWebhook } from "../ops/configure-webhook";
import { ConnectSlackInput, connectSlack } from "../ops/connect-slack";
import { AnswerInput, ControlOpsInput, JobStateInput, jobState, smokeAnswer, smokeControl } from "../ops/question";
import { RetentionInput, retention } from "../ops/retention";
import { SmokeInput, smokeTurn } from "../ops/smoke";
import { SmokeCommandInput, smokeCommand } from "../ops/smoke-command";
import { SmokeTakeoverInput, smokeTakeover } from "../ops/smoke-takeover";
import { OpenPrInput, openPr } from "../pr/open-pr";
import { ReconcileInput, reconcile } from "../reconcile/reconcile";
import { SyncRepoInput, syncRepo } from "../repo/sync-repo";
import { cloneSource, commandDepsOf, connectionStore, jobDepsOf, jobPrSecrets, REACTOR_READ_RETRY, readerOf, type JobWiring } from "../services";
import { ConnectLinearInput, connectLinear } from "../sources/connect-linear";
import { IngestSourceInput, ingestSource } from "../sources/ingest-source";
import { PollSourcesInput, pollSources } from "../sources/poll-sources";
import { linearConnection, sourceLinks } from "../sources/links";
import { SlackSyncInput, slackSync } from "../slack/slack-sync";
import { noCrash, parseSelfKill, selfKillAt } from "../turn/crash";
import type { ConnectionStore, TurnDeps } from "../turn/deps";
import { TURN_TIMINGS } from "../turn/deps";
import { runTurn } from "../turn/run-turn";
import { BuildWarmSnapshotInput, buildWarmSnapshot } from "../warm/build-warm-snapshot";
import { seedReadyBaseSnapshot } from "./seed-base-snapshot";

/**
 * The real factory on one machine: every production task, wired to Podman
 * sandboxes and the real GitHub App instead of Render. Start it with
 * `render workflows dev -- bun apps/workflows/src/dev/real.ts` (see local/up.sh).
 *
 * Differences from production, all forced by running without Render:
 * sandboxes are Podman containers (no snapshots, no suspend, egress not
 * filtered), the base snapshot row is seeded ready so no snapshot build is
 * ever started, and the dashboard is reached at FACTORY_PUBLIC_URL.
 * FACTORY_LOCAL_SCRATCH_TURNS=1 swaps the clone workspace for a scratch one,
 * for smoking a turn before a GitHub App exists. FACTORY_LOCAL_OPENCODE_AUTH_FILE
 * points at an auth.json to hand OpenCode turns as their credential file
 * (a `{}` file runs the keyless free models).
 */
const GROUP = SandboxGroupId.parse("sbg-local000000000000000");
const SANDBOX_ROOT = localSandboxRoot(process.env);
const SCRATCH = process.env.FACTORY_LOCAL_SCRATCH_TURNS === "1";
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("set DATABASE_URL to the local database");

const logOf =
  (component: string) =>
  (msg: string, fields: Record<string, unknown> = {}) =>
    console.error(JSON.stringify({ level: "info", component, msg, ...fields }));

function localConnections(db: Parameters<typeof connectionStore>[0]): ConnectionStore {
  const stored = connectionStore(db, sealingKeysFrom(process.env));
  const authFile = () => {
    const path = process.env.FACTORY_LOCAL_OPENCODE_AUTH_FILE;
    if (!path) return null;
    try {
      return readFileSync(path, "utf8");
    } catch {
      return null;
    }
  };
  return {
    method: async (provider) => (provider === "opencode" && authFile() !== null ? "subscription" : stored.method(provider)),
    open: async (provider) => {
      const text = provider === "opencode" ? authFile() : null;
      return text !== null ? { secret: { method: "subscription", authFile: text }, updatedAt: new Date() } : stored.open(provider);
    },
    writeBack: (provider, text, at) => stored.writeBack(provider, text, at),
  };
}

async function withRealDeps<T>(run: (wiring: JobWiring) => Promise<T>): Promise<T> {
  const keys = sealingKeysFrom(process.env);
  const database = createDatabase(databaseUrl as string, 3);
  try {
    const hash = baseProvision().hash;
    if (!(await baseSnapshotStore(database).findReady(hash, GROUP))) await seedReadyBaseSnapshot(database, hash, GROUP, "snp-local");
    const sandboxes = new SandboxClient(new PodmanSandboxApi({ root: SANDBOX_ROOT }), { pollMs: 50 });
    const tasks = renderTasks("local-dev", process.env.FACTORY_WORKFLOW_SLUG ?? "local", { localDev: true });
    const turnDeps = async (): Promise<TurnDeps> => ({
      db: database.db,
      sandboxes,
      groupId: GROUP,
      provisionHash: hash,
      tasks,
      maxRunning: (await loadSettings(database.db)).maxRunning,
      networkPolicy: { type: "allow-all" },
      sandboxEnv: {},
      llm: {
        baseUrl: process.env.FACTORY_LLM_URL ?? "http://127.0.0.1:3000/api/llm",
        tokenFor: (turn) => llmTurnToken(keys, turn),
        openCallWaitMs: 15_000,
      },
      connections: localConnections(database.db),
      repoSecrets: (repo) => unsealRepoSecrets(database.db, keys, repo),
      driver: {},
      workspace: { rootInSandbox: "/workspace", user: "runner" },
      source: SCRATCH ? { mode: "scratch" } : cloneSource(database.db, process.env),
      crash: noCrash,
      clock: () => new Date(),
      timings: TURN_TIMINGS,
      log: logOf("turn"),
    });
    return await run({
      db: database.db,
      tasks,
      sandboxes,
      driver: {},
      turnDeps,
      prReader: () => readerOf(database.db, process.env, REACTOR_READ_RETRY),
      publicUrl: async () => process.env.FACTORY_PUBLIC_URL ?? null,
    });
  } finally {
    await database.end();
  }
}

const LocalRunOps = z.strictObject({ crashAt: z.string(), workspace: z.literal("scratch") }).partial().optional();
const publicUrl = () => process.env.FACTORY_PUBLIC_URL ?? process.env.BETTER_AUTH_URL ?? "http://localhost:3000";
const baseTarget = async () => ({ provisionHash: baseProvision().hash, groupId: GROUP });

task({ name: "ping", plan: "starter" }, () => ({ ok: true, runtime: `bun ${Bun.version}` }));

task({ name: "runTurn", plan: "starter", timeoutSeconds: TASK_TIMEOUT_SECONDS.runTurn, retry: RETRY.runTurn }, async (ctx, turnId: string, ops?: unknown) => {
  const crashAt = LocalRunOps.parse(ops)?.crashAt;
  const crash = crashAt ? selfKillAt(parseSelfKill(crashAt)) : noCrash;
  return withRealDeps(async (wiring) =>
    runTurn({ ...(await wiring.turnDeps()), crash }, TurnId.parse(turnId), await beginTaskAttempt(wiring.db, "runTurn", ctx.metadata.taskRunId)),
  );
});

task({ name: "reviveTurn", plan: "starter" }, (_ctx, turnId: string) => withRealDeps(async (w) => reviveTurn(w.db, w.tasks, TurnId.parse(turnId))));
task({ name: "revivePr", plan: "starter" }, (_ctx, turnId: string) => withRealDeps(async (w) => revivePr(w.db, w.tasks, TurnId.parse(turnId))));

task({ name: "openPr", plan: "starter", timeoutSeconds: TASK_TIMEOUT_SECONDS.openPr, retry: RETRY.openPr }, async (ctx, input: unknown) =>
  withRealDeps(async (w) => {
    const keys = sealingKeysFrom(process.env);
    const credentials = await gitHubAppCredentials(w.db, keys);
    return openPr(
      {
        db: w.db,
        tasks: w.tasks,
        sandboxes: w.sandboxes,
        driver: {},
        async pullRequests(turn, handed) {
          return credentials ? pullRequests(gitHubApp(credentials), fetch, { secrets: await jobPrSecrets(w.db, keys, turn, handed) }) : null;
        },
        prReader: () => readerOf(w.db, process.env),
        crash: () => {},
        log: logOf("pr"),
      },
      OpenPrInput.parse(input),
      await beginTaskAttempt(w.db, "openPr", ctx.metadata.taskRunId),
    );
  }),
);

task({ name: "advanceJob", plan: "starter", timeoutSeconds: TASK_TIMEOUT_SECONDS.advanceJob, retry: RETRY.advanceJob }, async (ctx, input: unknown) => {
  const parsed = AdvanceInput.parse(input);
  return withRealDeps(async (w) => advanceJob(await jobDepsOf(w, ctx.metadata.taskRunId ?? `local:${randomUUID()}`, noJobCrash, process.env), parsed));
});

task({ name: "runCommand", plan: "starter", timeoutSeconds: TASK_TIMEOUT_SECONDS.runCommand, retry: RETRY.runCommand }, (_ctx, input: unknown) =>
  withRealDeps(async (w) => runCommand(commandDepsOf(w, noCommandCrash), RunCommandInput.parse(input))),
);

task({ name: "runChecks", plan: "starter", timeoutSeconds: TASK_TIMEOUT_SECONDS.runChecks, retry: RETRY.runChecks }, async (ctx, input: unknown) =>
  withRealDeps(async (w) =>
    runChecks({ ...(await w.turnDeps()), crash: () => {} }, RunChecksInput.parse(input), await beginTaskAttempt(w.db, "runChecks", ctx.metadata.taskRunId)),
  ),
);

task({ name: "reconcile", plan: "starter", timeoutSeconds: TASK_TIMEOUT_SECONDS.reconcile, retry: RETRY.reconcile }, (_ctx, input: unknown) =>
  withRealDeps(async (w) =>
    reconcile(
      { db: w.db, tasks: w.tasks, sandboxes: w.sandboxes, baseTarget, unparsedGroupId: process.env.RENDER_SANDBOX_GROUP_ID, clock: () => new Date(), log: logOf("reconcile") },
      ReconcileInput.parse(input),
    ),
  ),
);

task({ name: "retention", plan: "starter", timeoutSeconds: TASK_TIMEOUT_SECONDS.retention, retry: RETRY.retention }, (_ctx, input: unknown) =>
  withRealDeps(async (w) => retention({ db: w.db, policy: retentionPolicy(process.env), log: logOf("retention") }, RetentionInput.parse(input))),
);

task({ name: "slackSync", plan: "starter", timeoutSeconds: TASK_TIMEOUT_SECONDS.slackSync, retry: RETRY.slackSync }, async (ctx, input: unknown) =>
  withRealDeps(async (w) =>
    slackSync(
      { db: w.db, keys: sealingKeysFrom(process.env), baseUrl: publicUrl(), clock: () => new Date(), runId: ctx.metadata.taskRunId ?? `local:${randomUUID()}`, log: logOf("slack") },
      SlackSyncInput.parse(input),
    ),
  ),
);

task({ name: "connectSlack", plan: "starter", timeoutSeconds: TASK_TIMEOUT_SECONDS.connectSlack, retry: RETRY.connectSlack }, async (ctx, input: unknown) =>
  withRealDeps(async (w) =>
    connectSlack({ db: w.db, keys: sealingKeysFrom(process.env) }, ConnectSlackInput.parse(input), await beginTaskAttempt(w.db, "connectSlack", ctx.metadata.taskRunId)),
  ),
);

task({ name: "connectLinear", plan: "starter", timeoutSeconds: TASK_TIMEOUT_SECONDS.connectLinear, retry: RETRY.connectLinear }, async (ctx, input: unknown) =>
  withRealDeps(async (w) =>
    connectLinear(
      { db: w.db, keys: sealingKeysFrom(process.env), publicUrl: publicUrl(), endpoint: linearEndpoint(process.env) },
      ConnectLinearInput.parse(input),
      await beginTaskAttempt(w.db, "connectLinear", ctx.metadata.taskRunId),
    ),
  ),
);

task({ name: "configureWebhook", plan: "starter", timeoutSeconds: TASK_TIMEOUT_SECONDS.configureWebhook, retry: RETRY.configureWebhook }, (_ctx, input?: unknown) =>
  withRealDeps(async (w) => configureWebhook({ db: w.db, keys: sealingKeysFrom(process.env), publicUrl: publicUrl() }, ConfigureWebhookInput.parse(input ?? {}))),
);

task({ name: "ingestSource", plan: "starter", timeoutSeconds: TASK_TIMEOUT_SECONDS.ingestSource, retry: RETRY.ingestSource }, async (_ctx, input: unknown) =>
  withRealDeps(async (w) =>
    ingestSource(
      {
        db: w.db,
        tasks: async () => w.tasks,
        settings: await loadSettings(w.db),
        links: sourceLinks(w.db, {
          github: () => readerOf(w.db, process.env),
          linear: () => linearConnection(w.db, sealingKeysFrom(process.env), { endpoint: linearEndpoint(process.env) }),
        }),
        log: logOf("sources"),
      },
      IngestSourceInput.parse(input),
    ),
  ),
);

task({ name: "pollSources", plan: "starter", timeoutSeconds: TASK_TIMEOUT_SECONDS.pollSources, retry: RETRY.pollSources }, async (_ctx, input: unknown) =>
  withRealDeps(async (w) =>
    pollSources(
      {
        db: w.db,
        tasks: async () => w.tasks,
        settings: await loadSettings(w.db),
        links: sourceLinks(w.db, {
          github: () => readerOf(w.db, process.env),
          linear: () => linearConnection(w.db, sealingKeysFrom(process.env), { endpoint: linearEndpoint(process.env) }),
        }),
        log: logOf("sources"),
      },
      PollSourcesInput.parse(input),
    ),
  ),
);

task({ name: "connectLogin", plan: "starter", timeoutSeconds: TASK_TIMEOUT_SECONDS.connectLogin, retry: RETRY.connectLogin }, (_ctx, input: unknown) =>
  withRealDeps(async (w) =>
    connectLogin(
      {
        db: w.db,
        keys: sealingKeysFrom(process.env),
        sandboxes: w.sandboxes,
        groupId: GROUP,
        provisionHash: baseProvision().hash,
        clock: () => new Date(),
        pollMs: 500,
        log: logOf("login"),
      },
      ConnectLoginInput.parse(input),
    ),
  ),
);

task({ name: "syncRepo", plan: "starter", timeoutSeconds: TASK_TIMEOUT_SECONDS.syncRepo, retry: RETRY.syncRepo }, (_ctx, input: unknown) =>
  withRealDeps(async (w) =>
    syncRepo({ db: w.db, prReader: () => readerOf(w.db, process.env), clock: () => new Date(), tasks: w.tasks, baseTarget }, SyncRepoInput.parse(input)),
  ),
);

/** No snapshot capture exists locally, so a warm build fails while recording why; reconcile stops after three. */
task({ name: "buildWarmSnapshot", plan: "starter", timeoutSeconds: TASK_TIMEOUT_SECONDS.buildWarmSnapshot, retry: RETRY.buildWarmSnapshot }, async (ctx, input: unknown) =>
  withRealDeps(async (w) => buildWarmSnapshot({ ...(await w.turnDeps()), owner: ctx.metadata.taskRunId ?? `local:${randomUUID()}` }, BuildWarmSnapshotInput.parse(input))),
);

task({ name: "smokeTurn", plan: "starter" }, (_ctx, input: unknown) =>
  withRealDeps(async (w) => smokeTurn(w.db, w.tasks, SmokeInput.parse(input), (await w.turnDeps()).maxRunning)),
);
task({ name: "jobState", plan: "starter" }, (_ctx, input: unknown) => withRealDeps(async (w) => jobState(w.db, JobStateInput.parse(input), (await w.turnDeps()).maxRunning)));
task({ name: "smokeAnswer", plan: "starter" }, (_ctx, input: unknown) => withRealDeps(async (w) => smokeAnswer(w.db, w.tasks, AnswerInput.parse(input))));
task({ name: "smokeControl", plan: "starter" }, (_ctx, input: unknown) => withRealDeps(async (w) => smokeControl(w.db, w.tasks, ControlOpsInput.parse(input))));
task({ name: "smokeTakeover", plan: "starter" }, (_ctx, input: unknown) => withRealDeps(async (w) => smokeTakeover(w.db, w.tasks, SmokeTakeoverInput.parse(input))));
task({ name: "smokeCommand", plan: "starter" }, (_ctx, input: unknown) => withRealDeps(async (w) => smokeCommand(w.db, w.tasks, SmokeCommandInput.parse(input))));

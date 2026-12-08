import { HARNESSES, isProviderId, JOB_LIMITS, keptSandboxMs, LLM_TOKEN_PATTERN, type ProviderId, type RepoFullName, type TaskStarter, type TurnId } from "@factory/core";
import {
  connectionMethod,
  createDatabase,
  type Database,
  type Db,
  gitHubAppCredentials,
  harnessOfTurn,
  llmTurnToken,
  loadSettings,
  type SealingKeys,
  sealingKeysFrom,
  unsealConnection,
  unsealRepoSecrets,
  writeBackLogin,
} from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { authSecretValues, driverHost, type DriverHostOptions } from "@factory/driver/host";
import { setTimeout as sleep } from "node:timers/promises";
import { type AppCredentials, cloneAccess, gitHubApp, GitHubError, gitHubFetch, prReader, type PrReader, pullRequests, RATE_LIMIT_RETRY, type RetryPolicy, type Secret } from "@factory/github";
import { githubLink } from "@factory/sources/link";
import { baseProvision, type NetworkPolicy, renderSandboxApi, renderTasks, resolveSandboxGroupId, resolveWorkspaceId, SandboxClient, webServiceUrl, workflowSlug } from "@factory/sandbox";
import type { ChecksDeps } from "./checks/run-checks";
import type { CommandCrashHook } from "./command/crash";
import type { CommandDeps } from "./command/run-command";
import type { JobCrashHook } from "./job/crash";
import type { JobDeps } from "./job/deps";
import type { LoginDeps } from "./connect/login";
import type { ConfigureWebhookDeps } from "./ops/configure-webhook";
import type { ConnectSlackDeps } from "./ops/connect-slack";
import type { SlackSyncDeps } from "./slack/slack-sync";
import type { PrDeps } from "./pr/open-pr";
import type { ReconcileDeps } from "./reconcile/reconcile";
import type { SyncRepoDeps } from "./repo/sync-repo";
import type { WarmBuildDeps } from "./warm/build-warm-snapshot";
import type { IngestSourceDeps } from "./sources/ingest-source";
import type { SpikeLensDeps } from "./ops/spike-lens";
import { type CrashHook, noCrash } from "./turn/crash";
import { runTurn } from "./turn/run-turn";
import { Refused } from "./failure";
import { authOf } from "./turn/connection";
import { type CloneCredential, type ConnectionStore, type RepoAccess, TURN_TIMINGS, type TurnDeps, type WorkspaceSource } from "./turn/deps";

type Env = Record<string, string | undefined>;

export const jobEgress = (llmBaseUrl: string): NetworkPolicy => ({ type: "allow-list", hosts: [new URL(llmBaseUrl).hostname, "registry.npmjs.org", "github.com", "codeload.github.com"] });

export const llmBaseUrl = (publicUrl: string) => new URL("/api/llm", publicUrl).toString();

export type ProviderSecrets = { provider: ProviderId; values: readonly string[] };

export const prSecrets = (keys: SealingKeys, turn: TurnId, credential: ProviderSecrets | null = null): Secret[] => [
  { name: "ANTHROPIC_AUTH_TOKEN", value: llmTurnToken(keys, turn) },
  { name: "a turn's model token", pattern: LLM_TOKEN_PATTERN },
  ...(credential ? [...new Set(credential.values)].map((value) => ({ name: `the ${HARNESSES[credential.provider].label} credential`, value })) : []),
];

export async function jobPrSecrets(db: Db, keys: SealingKeys, turn: TurnId, handed: readonly string[]): Promise<Secret[]> {
  const harness = await harnessOfTurn(db, turn);
  if (!isProviderId(harness)) return prSecrets(keys, turn);
  const opened = await unsealConnection(db, keys, harness);
  return prSecrets(keys, turn, { provider: harness, values: [...handed, ...(opened ? authSecretValues(authOf(opened.secret)) : [])] });
}

export const connectionStore = (db: Db, keys: SealingKeys): ConnectionStore => ({
  method: (provider) => connectionMethod(db, provider),
  open: (provider) => unsealConnection(db, keys, provider),
  writeBack: (provider, authFile, readAt) => writeBackLogin(db, keys, provider, authFile, readAt),
});

const LLM_SETTLE_MS = 15_000;

const required = (env: Env, ...names: string[]) => {
  const missing = names.filter((name) => !env[name]);
  if (missing.length) throw new Error(`the Workflow service needs ${missing.join(", ")} in its environment`);
};

const log = (msg: string, fields: Record<string, unknown> = {}) => console.error(JSON.stringify({ level: "info", component: "turn", msg, ...fields }));

async function migrateAndOpenDatabase(url: string, poolSize: number): Promise<Database> {
  await migrate(url);
  return createDatabase(url, poolSize);
}

export function cloneSource(db: Db, env: Env): WorkspaceSource {
  const app = async () => {
    const credentials = await gitHubAppCredentials(db, sealingKeysFrom(env));
    return credentials ? gitHubApp(credentials) : null;
  };
  return {
    mode: "clone",
    async access(repo: RepoFullName): Promise<RepoAccess> {
      const github = await app();
      if (!github) return { kind: "blocked", outcome: "failed_no_github_app" };
      try {
        await github.installationId(repo);
        return { kind: "granted" };
      } catch (error) {
        if (error instanceof GitHubError && error.status === 404) return { kind: "blocked", outcome: "failed_github_not_installed" };
        throw error;
      }
    },
    async mint(repo: RepoFullName): Promise<CloneCredential> {
      const github = await app();
      if (!github) throw new Refused("the GitHub App was removed before the clone");
      const { cloneUrl, token } = await cloneAccess(github, repo);
      return { cloneUrl, token, revoke: () => github.revoke(token) };
    },
  };
}

/** The reactor passes REACTOR_READ_RETRY: it waits out no rate limit in the run, since its outage path retries in a minute. */
export const REACTOR_READ_RETRY: RetryPolicy = { ...RATE_LIMIT_RETRY, attempts: 1 };

export async function readerOf(db: Db, env: Env, retry: RetryPolicy = RATE_LIMIT_RETRY) {
  const credentials = await gitHubAppCredentials(db, sealingKeysFrom(env));
  return credentials ? prReader(credentials, gitHubFetch(env), retry) : null;
}

export interface RunOptions {
  crash: CrashHook;
  workspace?: WorkspaceSource["mode"];
}

async function turnDepsOf(db: Db, sandboxes: SandboxClient, tasks: TaskStarter, publicUrl: string, { crash, workspace = "clone" }: RunOptions, env: Env): Promise<TurnDeps> {
  const sealingKeys = sealingKeysFrom(env);
  const baseUrl = llmBaseUrl(publicUrl);
  return {
    db,
    sandboxes,
    groupId: await resolveSandboxGroupId(sandboxes, env.RENDER_SANDBOX_GROUP_ID),
    provisionHash: baseProvision().hash,
    tasks,
    maxRunning: (await loadSettings(db)).maxRunning,
    networkPolicy: jobEgress(baseUrl),
    sandboxEnv: {},
    llm: { baseUrl, tokenFor: (turn) => llmTurnToken(sealingKeys, turn), openCallWaitMs: LLM_SETTLE_MS },
    connections: connectionStore(db, sealingKeys),
    repoSecrets: (repo) => unsealRepoSecrets(db, sealingKeys, repo),
    driver: {},
    workspace: { rootInSandbox: "/workspace", user: "runner" },
    source: workspace === "clone" ? cloneSource(db, env) : { mode: "scratch" },
    crash,
    clock: () => new Date(),
    timings: TURN_TIMINGS,
    log,
  };
}

const TURN_ENV = ["DATABASE_URL", "RENDER_API_KEY", "FACTORY_ENCRYPTION_KEY"] as const;

export async function withTurnDeps<T>(options: RunOptions, run: (deps: TurnDeps) => Promise<T>, env: Env = process.env): Promise<T> {
  required(env, ...TURN_ENV);
  const apiKey = env.RENDER_API_KEY as string;
  const publicUrl = await webServiceUrl(apiKey, env);
  const sandboxes = new SandboxClient(renderSandboxApi(apiKey, await resolveWorkspaceId(apiKey, env.RENDER_WORKSPACE_ID)));
  const database = await migrateAndOpenDatabase(env.DATABASE_URL as string, 3);
  try {
    return await run(await turnDepsOf(database.db, sandboxes, renderTasks(apiKey, await workflowSlug(apiKey, env)), publicUrl, options, env));
  } finally {
    await database.end();
  }
}

export async function withPrDeps<T>(run: (deps: PrDeps) => Promise<T>, env: Env = process.env): Promise<T> {
  required(env, "DATABASE_URL", "RENDER_API_KEY");
  const apiKey = env.RENDER_API_KEY as string;
  const database = await migrateAndOpenDatabase(env.DATABASE_URL as string, 2);
  try {
    return await run({
      db: database.db,
      tasks: renderTasks(apiKey, await workflowSlug(apiKey, env)),
      sandboxes: new SandboxClient(renderSandboxApi(apiKey, await resolveWorkspaceId(apiKey, env.RENDER_WORKSPACE_ID))),
      driver: {},
      async pullRequests(turn, handed) {
        const keys = sealingKeysFrom(env);
        const credentials = await gitHubAppCredentials(database.db, keys);
        return credentials ? pullRequests(gitHubApp(credentials), fetch, { secrets: await jobPrSecrets(database.db, keys, turn, handed) }) : null;
      },
      prReader: () => readerOf(database.db, env),
      crash: () => {},
      log: (msg, fields = {}) => console.error(JSON.stringify({ level: "info", component: "pr", msg, ...fields })),
    });
  } finally {
    await database.end();
  }
}

export interface SandboxWiring {
  db: Db;
  tasks: TaskStarter;
  sandboxes: SandboxClient;
  driver?: DriverHostOptions;
}

export interface JobWiring extends SandboxWiring {
  /** advanceJob follows a stopped turn itself (its runTurn run was cancelled), so it carries what runTurn's loop needs. */
  turnDeps: () => Promise<TurnDeps>;
  prReader: () => Promise<PrReader | null>;
  /** Absent in local dev, where only `FACTORY_PUBLIC_URL` names the dashboard. */
  publicUrl?: () => Promise<string | null>;
}

export async function jobDepsOf(wiring: JobWiring, runId: string, crash: JobCrashHook, env: Env): Promise<JobDeps> {
  const host = (sandboxId: Parameters<typeof driverHost>[1]) => driverHost(wiring.sandboxes, sandboxId, wiring.driver);
  return {
    db: wiring.db,
    runId,
    tasks: wiring.tasks,
    maxRunning: (await loadSettings(wiring.db)).maxRunning,
    keptSandboxMs: keptSandboxMs(env, JOB_LIMITS.keptSandboxMs),
    llmSettleMs: LLM_SETTLE_MS,
    sandboxes: wiring.sandboxes,
    deliverControl: (sandboxId, turn, message) => host(sandboxId).control(turn, message),
    stopCommand: (sandboxId, id) => host(sandboxId).stopCommand(id),
    async followTurn(turn) {
      await runTurn(await wiring.turnDeps(), turn, { runId: `advanceJob:${turn}`, last: false });
    },
    prReader: wiring.prReader,
    publicUrl: wiring.publicUrl ?? (async () => env.FACTORY_PUBLIC_URL ?? null),
    crash,
    clock: () => new Date(),
    sleep: (ms) => sleep(ms),
    log: (msg, fields = {}) => console.error(JSON.stringify({ level: "info", component: "reactor", msg, ...fields })),
  };
}

export function commandDepsOf(wiring: SandboxWiring, crash: CommandCrashHook): CommandDeps {
  const host = (sandboxId: Parameters<typeof driverHost>[1]) => driverHost(wiring.sandboxes, sandboxId, wiring.driver);
  return {
    db: wiring.db,
    tasks: wiring.tasks,
    exec: (sandboxId, command, onData) => host(sandboxId).execCommand(command.id, command.workspace, command.text, onData),
    stop: (sandboxId, id) => host(sandboxId).stopCommand(id),
    crash,
    clock: () => new Date(),
    log: (msg, fields = {}) => console.error(JSON.stringify({ level: "info", component: "command", msg, ...fields })),
  };
}

export async function withJobDeps<T>(runId: string, crash: JobCrashHook, run: (deps: JobDeps) => Promise<T>, env: Env = process.env): Promise<T> {
  required(env, ...TURN_ENV);
  const apiKey = env.RENDER_API_KEY as string;
  const database = await migrateAndOpenDatabase(env.DATABASE_URL as string, 2);
  const tasks = renderTasks(apiKey, await workflowSlug(apiKey, env));
  const sandboxes = new SandboxClient(renderSandboxApi(apiKey, await resolveWorkspaceId(apiKey, env.RENDER_WORKSPACE_ID)));
  try {
    let publicUrl: Promise<string | null> | undefined;
    const wiring: JobWiring = {
      db: database.db,
      tasks,
      sandboxes,
      turnDeps: async () => turnDepsOf(database.db, sandboxes, tasks, await webServiceUrl(apiKey, env), { crash: noCrash }, env),
      prReader: () => readerOf(database.db, env, REACTOR_READ_RETRY),
      publicUrl: () => (publicUrl ??= webServiceUrl(apiKey, env).catch(() => null)),
    };
    return await run(await jobDepsOf(wiring, runId, crash, env));
  } finally {
    await database.end();
  }
}

/** A runChecks run needs what a turn's run needs to make a sandbox, fetch the repo and run its setup. */
export function withChecksDeps<T>(crash: ChecksDeps["crash"], run: (deps: ChecksDeps) => Promise<T>, env: Env = process.env): Promise<T> {
  return withTurnDeps({ crash: noCrash }, (deps) => run({ ...deps, crash }), env);
}

export async function withCommandDeps<T>(crash: CommandCrashHook, run: (deps: CommandDeps) => Promise<T>, env: Env = process.env): Promise<T> {
  required(env, "DATABASE_URL", "RENDER_API_KEY");
  const apiKey = env.RENDER_API_KEY as string;
  const database = await migrateAndOpenDatabase(env.DATABASE_URL as string, 2);
  const sandboxes = new SandboxClient(renderSandboxApi(apiKey, await resolveWorkspaceId(apiKey, env.RENDER_WORKSPACE_ID)));
  try {
    return await run(commandDepsOf({ db: database.db, tasks: renderTasks(apiKey, await workflowSlug(apiKey, env)), sandboxes }, crash));
  } finally {
    await database.end();
  }
}

export async function withConfigureWebhookDeps<T>(run: (deps: ConfigureWebhookDeps) => Promise<T>, env: Env = process.env): Promise<T> {
  required(env, "DATABASE_URL", "RENDER_API_KEY", "FACTORY_ENCRYPTION_KEY");
  const publicUrl = await webServiceUrl(env.RENDER_API_KEY as string, env);
  const database = await migrateAndOpenDatabase(env.DATABASE_URL as string, 2);
  try {
    return await run({ db: database.db, keys: sealingKeysFrom(env), publicUrl });
  } finally {
    await database.end();
  }
}

export async function withConnectSlackDeps<T>(run: (deps: ConnectSlackDeps) => Promise<T>, env: Env = process.env): Promise<T> {
  required(env, "DATABASE_URL", "FACTORY_ENCRYPTION_KEY");
  const database = await migrateAndOpenDatabase(env.DATABASE_URL as string, 1);
  try {
    return await run({ db: database.db, keys: sealingKeysFrom(env) });
  } finally {
    await database.end();
  }
}

export async function withSlackSyncDeps<T>(runId: string, run: (deps: SlackSyncDeps) => Promise<T>, env: Env = process.env): Promise<T> {
  required(env, "DATABASE_URL", "RENDER_API_KEY", "FACTORY_ENCRYPTION_KEY");
  const baseUrl = env.FACTORY_PUBLIC_URL ?? (await webServiceUrl(env.RENDER_API_KEY as string, env));
  const database = await migrateAndOpenDatabase(env.DATABASE_URL as string, 1);
  try {
    return await run({
      db: database.db,
      keys: sealingKeysFrom(env),
      baseUrl,
      clock: () => new Date(),
      runId,
      log: (msg, fields = {}) => console.error(JSON.stringify({ level: "info", component: "slack", msg, ...fields })),
    });
  } finally {
    await database.end();
  }
}

/** The base snapshot jobs start from: the shipped script's hash in the group job sandboxes run in. */
const baseTargetOf = (sandboxes: SandboxClient, env: Env) => async () => ({ provisionHash: baseProvision().hash, groupId: await resolveSandboxGroupId(sandboxes, env.RENDER_SANDBOX_GROUP_ID) });

export async function withSyncRepoDeps<T>(run: (deps: SyncRepoDeps) => Promise<T>, env: Env = process.env): Promise<T> {
  required(env, "DATABASE_URL", "RENDER_API_KEY", "FACTORY_ENCRYPTION_KEY");
  const apiKey = env.RENDER_API_KEY as string;
  const sandboxes = new SandboxClient(renderSandboxApi(apiKey, await resolveWorkspaceId(apiKey, env.RENDER_WORKSPACE_ID)));
  const database = await migrateAndOpenDatabase(env.DATABASE_URL as string, 1);
  try {
    return await run({ db: database.db, prReader: () => readerOf(database.db, env), clock: () => new Date(), tasks: renderTasks(apiKey, await workflowSlug(apiKey, env)), baseTarget: baseTargetOf(sandboxes, env) });
  } finally {
    await database.end();
  }
}

/** A warm build makes a sandbox, clones main and runs its setup as a turn's run does; the run's id holds the lease. */
export function withWarmBuildDeps<T>(owner: string, run: (deps: WarmBuildDeps) => Promise<T>, env: Env = process.env): Promise<T> {
  return withTurnDeps({ crash: noCrash }, (deps) => run({ ...deps, owner }), env);
}

export async function withGitHubApp<T>(run: (credentials: AppCredentials) => Promise<T>, env: Env = process.env): Promise<T> {
  required(env, "DATABASE_URL", "FACTORY_ENCRYPTION_KEY");
  const database = await migrateAndOpenDatabase(env.DATABASE_URL as string, 1);
  try {
    const credentials = await gitHubAppCredentials(database.db, sealingKeysFrom(env));
    if (!credentials) throw new Refused("no GitHub App is set up");
    return await run(credentials);
  } finally {
    await database.end();
  }
}

export async function withReconcileDeps<T>(run: (deps: ReconcileDeps) => Promise<T>, env: Env = process.env): Promise<T> {
  required(env, "DATABASE_URL", "RENDER_API_KEY");
  const apiKey = env.RENDER_API_KEY as string;
  const sandboxes = new SandboxClient(renderSandboxApi(apiKey, await resolveWorkspaceId(apiKey, env.RENDER_WORKSPACE_ID)));
  const database = await migrateAndOpenDatabase(env.DATABASE_URL as string, 2);
  try {
    return await run({
      db: database.db,
      tasks: renderTasks(apiKey, await workflowSlug(apiKey, env)),
      sandboxes,
      baseTarget: baseTargetOf(sandboxes, env),
      clock: () => new Date(),
      log: (msg, fields = {}) => console.error(JSON.stringify({ level: "info", component: "reconcile", msg, ...fields })),
    });
  } finally {
    await database.end();
  }
}

export async function withIngestDeps<T>(run: (deps: IngestSourceDeps) => Promise<T>, env: Env = process.env): Promise<T> {
  required(env, "DATABASE_URL", "RENDER_API_KEY", "FACTORY_ENCRYPTION_KEY");
  const apiKey = env.RENDER_API_KEY as string;
  const database = await migrateAndOpenDatabase(env.DATABASE_URL as string, 2);
  try {
    const reader = await readerOf(database.db, env);
    return await run({
      db: database.db,
      tasks: async () => renderTasks(apiKey, await workflowSlug(apiKey, env)),
      settings: await loadSettings(database.db),
      links: { github: reader ? githubLink(reader, database.db) : null },
      log: (msg, fields = {}) => console.error(JSON.stringify({ level: "info", component: "sources", msg, ...fields })),
    });
  } finally {
    await database.end();
  }
}

export async function withSpikeLensDeps<T>(run: (deps: SpikeLensDeps) => Promise<T>, env: Env = process.env): Promise<T> {
  required(env, "DATABASE_URL", "RENDER_API_KEY");
  const apiKey = env.RENDER_API_KEY as string;
  const api = renderSandboxApi(apiKey, await resolveWorkspaceId(apiKey, env.RENDER_WORKSPACE_ID));
  const database = await migrateAndOpenDatabase(env.DATABASE_URL as string, 1);
  try {
    return await run({ db: database.db, api, sandboxes: new SandboxClient(api), clock: () => new Date() });
  } finally {
    await database.end();
  }
}

const LOGIN_POLL_MS = 500;

export async function withLoginDeps<T>(run: (deps: LoginDeps) => Promise<T>, env: Env = process.env): Promise<T> {
  required(env, "DATABASE_URL", "RENDER_API_KEY", "FACTORY_ENCRYPTION_KEY");
  const apiKey = env.RENDER_API_KEY as string;
  const sandboxes = new SandboxClient(renderSandboxApi(apiKey, await resolveWorkspaceId(apiKey, env.RENDER_WORKSPACE_ID)));
  const database = await migrateAndOpenDatabase(env.DATABASE_URL as string, 1);
  try {
    return await run({
      db: database.db,
      keys: sealingKeysFrom(env),
      sandboxes,
      groupId: await resolveSandboxGroupId(sandboxes, env.RENDER_SANDBOX_GROUP_ID),
      provisionHash: baseProvision().hash,
      clock: () => new Date(),
      pollMs: LOGIN_POLL_MS,
      log: (msg, fields = {}) => console.error(JSON.stringify({ level: "info", component: "login", msg, ...fields })),
    });
  } finally {
    await database.end();
  }
}

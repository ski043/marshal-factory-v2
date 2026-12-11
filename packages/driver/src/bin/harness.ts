import type { HarnessId } from "@factory/core";
import { LOGIN_FILES, type TurnAuth } from "../protocol";

export type AuthOf<K extends TurnAuth["kind"]> = Extract<TurnAuth, { kind: K }>;

type CredentialEnv = { readonly [K in TurnAuth["kind"]]?: (auth: AuthOf<K>) => Readonly<Record<string, string>> };

export type ProfileCredentials = { env: CredentialEnv; loginFile: string | null };

/** Claude Code on its own credential talks to api.anthropic.com only, the one host its sandbox may reach. */
const CLAUDE_DIRECT = { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1", CLAUDE_CODE_DISABLE_FEATURE_FLAGS: "1" } as const;

export type ModelSetting = { via: "env"; name: string } | { via: "config_option" };

export type HarnessProfile = {
  harness: HarnessId;
  command: readonly string[];
  env: (credsDir: string) => Readonly<Record<string, string>>;
  credentials: ProfileCredentials;
  model: ModelSetting;
  modeAfterNew: string | null;
  user: string | null;
  cancelGraceMs: number;
};

const CANCEL_GRACE_MS = 30_000;

export const HARNESS_PROFILES: { readonly [H in HarnessId]: HarnessProfile & { harness: H } } = {
  claude: {
    harness: "claude",
    command: ["claude-agent-acp"],
    env: () => ({ IS_SANDBOX: "1" }),
    credentials: {
      env: {
        proxy: (auth) => ({ ANTHROPIC_BASE_URL: auth.base_url, ANTHROPIC_AUTH_TOKEN: auth.token }),
        api_key: (auth) => ({ ANTHROPIC_API_KEY: auth.value, ...CLAUDE_DIRECT }),
        oauth_token: (auth) => ({ CLAUDE_CODE_OAUTH_TOKEN: auth.value, ...CLAUDE_DIRECT }),
      },
      loginFile: null,
    },
    model: { via: "env", name: "ANTHROPIC_MODEL" },
    modeAfterNew: "bypassPermissions",
    user: "runner",
    cancelGraceMs: CANCEL_GRACE_MS,
  },
  codex: {
    harness: "codex",
    command: ["codex-acp"],
    env: (credsDir) => ({ CODEX_HOME: credsDir, NO_BROWSER: "1", INITIAL_AGENT_MODE: "agent-full-access" }),
    credentials: { env: { api_key: (auth) => ({ CODEX_API_KEY: auth.value, DEFAULT_AUTH_REQUEST: JSON.stringify({ methodId: "api-key" }) }) }, loginFile: LOGIN_FILES.codex },
    model: { via: "config_option" },
    modeAfterNew: null,
    user: "runner",
    cancelGraceMs: CANCEL_GRACE_MS,
  },
  cursor: {
    harness: "cursor",
    command: ["agent", "--force", "--approve-mcps", "acp"],
    env: (credsDir) => ({ NO_OPEN_BROWSER: "1", AGENT_CLI_CREDENTIAL_STORE: "file", XDG_CONFIG_HOME: credsDir }),
    credentials: { env: { api_key: (auth) => ({ CURSOR_API_KEY: auth.value }) }, loginFile: LOGIN_FILES.cursor },
    model: { via: "config_option" },
    modeAfterNew: null,
    user: "runner",
    cancelGraceMs: CANCEL_GRACE_MS,
  },
  grok: {
    harness: "grok",
    command: ["grok", "agent", "--always-approve", "stdio"],
    env: (credsDir) => ({ GROK_DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1", GROK_AUTH_PATH: `${credsDir}/auth.json` }),
    credentials: { env: { api_key: (auth) => ({ XAI_API_KEY: auth.value }) }, loginFile: LOGIN_FILES.grok },
    model: { via: "config_option" },
    modeAfterNew: null,
    user: "runner",
    cancelGraceMs: CANCEL_GRACE_MS,
  },
};

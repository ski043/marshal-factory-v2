import type { HarnessId } from "@factory/core";
import { LOGIN_FILES } from "../protocol";

export type ProfileCredentials = { kind: "proxy" } | { kind: "own"; keyEnv: (key: string) => Readonly<Record<string, string>>; loginFile: string };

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
    credentials: { kind: "proxy" },
    model: { via: "env", name: "ANTHROPIC_MODEL" },
    modeAfterNew: "bypassPermissions",
    user: "runner",
    cancelGraceMs: CANCEL_GRACE_MS,
  },
  codex: {
    harness: "codex",
    command: ["codex-acp"],
    env: (credsDir) => ({ CODEX_HOME: credsDir, NO_BROWSER: "1", INITIAL_AGENT_MODE: "agent-full-access" }),
    credentials: { kind: "own", keyEnv: (key) => ({ CODEX_API_KEY: key, DEFAULT_AUTH_REQUEST: JSON.stringify({ methodId: "api-key" }) }), loginFile: LOGIN_FILES.codex },
    model: { via: "config_option" },
    modeAfterNew: null,
    user: "runner",
    cancelGraceMs: CANCEL_GRACE_MS,
  },
  cursor: {
    harness: "cursor",
    command: ["agent", "--force", "--approve-mcps", "acp"],
    env: (credsDir) => ({ NO_OPEN_BROWSER: "1", AGENT_CLI_CREDENTIAL_STORE: "file", XDG_CONFIG_HOME: credsDir }),
    credentials: { kind: "own", keyEnv: (key) => ({ CURSOR_API_KEY: key }), loginFile: LOGIN_FILES.cursor },
    model: { via: "config_option" },
    modeAfterNew: null,
    user: "runner",
    cancelGraceMs: CANCEL_GRACE_MS,
  },
  grok: {
    harness: "grok",
    command: ["grok", "agent", "--always-approve", "stdio"],
    env: (credsDir) => ({ GROK_DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1", GROK_AUTH_PATH: `${credsDir}/auth.json` }),
    credentials: { kind: "own", keyEnv: (key) => ({ XAI_API_KEY: key }), loginFile: LOGIN_FILES.grok },
    model: { via: "config_option" },
    modeAfterNew: null,
    user: "runner",
    cancelGraceMs: CANCEL_GRACE_MS,
  },
};

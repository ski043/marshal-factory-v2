import type { HarnessId } from "@factory/core";

/** How the agent gets the owner's key, and where its login file lives under its creds dir. */
export type ProfileCredentials = { kind: "proxy" } | { kind: "own"; keyEnv: (key: string) => Readonly<Record<string, string>>; loginFile: string };

/** Claude reads its model from env; the others take it as the session's `model` config option. */
export type ModelSetting = { via: "env"; name: string } | { via: "config_option" };

export type HarnessProfile = {
  harness: HarnessId;
  command: readonly string[];
  /** `creds` is this harness's creds dir. */
  env: (creds: string) => Readonly<Record<string, string>>;
  credentials: ProfileCredentials;
  model: ModelSetting;
  /** Null keeps the agent's default mode. */
  modeAfterNew: string | null;
  /** Null runs the agent as the driver's own user. */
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
    env: (creds) => ({ CODEX_HOME: creds, NO_BROWSER: "1", INITIAL_AGENT_MODE: "agent-full-access" }),
    credentials: { kind: "own", keyEnv: (key) => ({ CODEX_API_KEY: key, DEFAULT_AUTH_REQUEST: JSON.stringify({ methodId: "api-key" }) }), loginFile: "auth.json" },
    model: { via: "config_option" },
    modeAfterNew: null,
    user: "runner",
    cancelGraceMs: CANCEL_GRACE_MS,
  },
  cursor: {
    harness: "cursor",
    command: ["agent", "--force", "--approve-mcps", "acp"],
    env: (creds) => ({ NO_OPEN_BROWSER: "1", AGENT_CLI_CREDENTIAL_STORE: "file", XDG_CONFIG_HOME: creds }),
    credentials: { kind: "own", keyEnv: (key) => ({ CURSOR_API_KEY: key }), loginFile: "cursor/auth.json" },
    model: { via: "config_option" },
    modeAfterNew: null,
    user: "runner",
    cancelGraceMs: CANCEL_GRACE_MS,
  },
  grok: {
    harness: "grok",
    command: ["grok", "agent", "--always-approve", "stdio"],
    env: (creds) => ({ GROK_DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1", GROK_AUTH_PATH: `${creds}/auth.json` }),
    credentials: { kind: "own", keyEnv: (key) => ({ XAI_API_KEY: key }), loginFile: "auth.json" },
    model: { via: "config_option" },
    modeAfterNew: null,
    user: "runner",
    cancelGraceMs: CANCEL_GRACE_MS,
  },
};

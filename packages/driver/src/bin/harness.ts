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
  sessionMeta: SessionMeta | null;
};

export type SessionMeta = Readonly<Record<string, unknown>>;

const CANCEL_GRACE_MS = 30_000;

export const pstackPluginDir = (root: string) => `${root}/pstack/plugins/pstack`;
export const factoryPluginDir = (root: string) => `${root}/skills`;
export const PSTACK_SKILLS = [
  "poteto-mode",
  "how",
  "why",
  "tdd",
  "architect",
  "figure-it-out",
  "fix-ci",
  "fix-merge-conflicts",
  "unslop",
  "deslop",
  "no-comments",
  "technical-writing",
  "typescript-best-practices",
  "show-me-your-work",
  "principle-attack-the-premise",
  "principle-boundary-discipline",
  "principle-build-the-lever",
  "principle-encode-lessons-in-structure",
  "principle-exhaust-the-design-space",
  "principle-experience-first",
  "principle-explain-the-number",
  "principle-fix-root-causes",
  "principle-foundational-thinking",
  "principle-guard-the-context-window",
  "principle-laziness-protocol",
  "principle-make-operations-idempotent",
  "principle-migrate-callers-then-delete-legacy-apis",
  "principle-minimize-reader-load",
  "principle-model-the-domain",
  "principle-never-block-on-the-human",
  "principle-outcome-oriented-execution",
  "principle-prove-it-works",
  "principle-redesign-from-first-principles",
  "principle-separate-before-serializing-shared-state",
  "principle-sequence-verifiable-units",
  "principle-subtract-before-you-add",
  "principle-test-behavior-not-implementation",
  "principle-type-system-discipline",
] as const;

/**
 * Claude Code lists skills in about 8 100 characters and drops descriptions past that, so the filter keeps only the factory's own.
 * Filtering out the built-in workflow-authoring skill inlines it into the Workflow tool's description, and a turn has no use for Workflow.
 * A sandbox from a snapshot older than pstack has no pstack plugin, so it gets the factory skill alone, which the driver writes every turn.
 */
function claudeSessionMeta(root: string, exists: (path: string) => boolean): SessionMeta {
  const pstack = exists(pstackPluginDir(root));
  return {
    claudeCode: {
      options: {
        plugins: [{ type: "local", path: factoryPluginDir(root) }, ...(pstack ? [{ type: "local", path: pstackPluginDir(root) }] : [])],
        skills: ["factory:factory", ...(pstack ? PSTACK_SKILLS.map((name) => `pstack:${name}`) : [])],
        disallowedTools: ["Workflow"],
      },
    },
  };
}

/** What each harness's session/new and session/load carry, given the factory root and which of its paths this sandbox has. */
export const SESSION_META: { readonly [H in HarnessId]: (root: string, exists: (path: string) => boolean) => SessionMeta | null } = {
  claude: claudeSessionMeta,
  codex: () => null,
  cursor: () => null,
  grok: () => null,
  opencode: () => null,
};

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
    sessionMeta: null,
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
    sessionMeta: null,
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
    sessionMeta: null,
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
    sessionMeta: null,
  },
  // OpenCode reads auth from $XDG_DATA_HOME/opencode/auth.json, so the data
  // home sits inside the creds dir the login file is written into. The dir is
  // refilled each turn, so a stored session does not survive it: a resumed
  // session that fails to load falls back to a new one with a resume summary.
  opencode: {
    harness: "opencode",
    command: ["opencode", "acp"],
    env: (credsDir) => ({ XDG_DATA_HOME: `${credsDir}/xdg`, OPENCODE_DISABLE_AUTOUPDATE: "1" }),
    credentials: { env: { api_key: (auth) => ({ OPENCODE_API_KEY: auth.value }) }, loginFile: "xdg/opencode/auth.json" },
    model: { via: "config_option" },
    modeAfterNew: null,
    user: "runner",
    cancelGraceMs: CANCEL_GRACE_MS,
    sessionMeta: null,
  },
};

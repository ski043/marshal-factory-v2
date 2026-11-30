import type { ProviderId } from "./harness";
import { SWEEP } from "./sweep";

export const LOGIN_STATES = ["starting", "waiting", "approved", "failed", "expired", "cancelled"] as const;
export type LoginState = (typeof LOGIN_STATES)[number];
export const OPEN_LOGIN_STATES = ["starting", "waiting"] as const satisfies readonly LoginState[];
export type OpenLoginState = (typeof OPEN_LOGIN_STATES)[number];

export const isOpenLoginState = (state: LoginState): state is OpenLoginState => OPEN_LOGIN_STATES.some((open) => open === state);

type LoginTimes = { state: LoginState; createdAt: Date; expiresAt: Date | null };

/** When an open login is over even if its task died without closing it: the link's grace for a waiting row, the sandbox's life otherwise. */
export const loginDeadline = (login: LoginTimes): Date =>
  login.expiresAt ? new Date(login.expiresAt.getTime() + LOGIN_TIMINGS.exitGraceMs) : new Date(login.createdAt.getTime() + SWEEP.loginKeepMs);

export const loginStateAt = (login: LoginTimes, now: Date): LoginState => {
  if (!isOpenLoginState(login.state) || now < loginDeadline(login)) return login.state;
  return login.expiresAt ? "expired" : "failed";
};

export const isLiveLogin = (login: LoginTimes, now: Date): boolean => isOpenLoginState(loginStateAt(login, now));

export interface LoginPrompt {
  url: string;
  userCode: string | null;
}

export type Login =
  | { state: "starting"; startedAt: Date }
  | ({ state: "waiting"; expiresAt: Date } & LoginPrompt)
  | { state: "approved" }
  | { state: "failed"; error: string }
  | { state: "expired"; error: string }
  | { state: "cancelled" };

export type LoginEvent =
  /** Everything the CLI printed so far, both streams: Grok prints its prompt on stderr. */
  | { kind: "output"; text: string; at: Date }
  | { kind: "exit"; code: number; loginFile: string | null; lastLine: string; at: Date }
  | { kind: "tick"; at: Date }
  | { kind: "cancelled" }
  | { kind: "crashed"; error: string };

const CREDS_ROOT = "/factory/creds";

export interface LoginSpec {
  command: string;
  loginFile: string;
  linkLifetimeMs: number;
  prompt: (output: string) => LoginPrompt | null;
}

const minutes = (n: number) => n * 60_000;

const asRunner = (dir: string, env: string, cli: string, setup: string[] = []) =>
  [
    "set -e",
    `install -d -m 0755 ${CREDS_ROOT}`,
    `install -d -o runner -g runner -m 0700 ${dir}`,
    ...setup,
    `cd "$(getent passwd runner | cut -d: -f6)"`,
    `exec runuser -u runner -- env ${env} ${cli} </dev/null`,
  ].join("\n");

const codexHome = `${CREDS_ROOT}/codex`;
const cursorConfig = `${CREDS_ROOT}/cursor`;
const grokAuth = `${CREDS_ROOT}/grok/auth.json`;

const firstMatch = (text: string, pattern: RegExp) => pattern.exec(text)?.[1] ?? null;

export const LOGIN_SPECS: Record<ProviderId, LoginSpec> = {
  codex: {
    command: asRunner(codexHome, `CODEX_HOME=${codexHome} NO_BROWSER=1`, "codex login --device-auth", [
      `printf 'cli_auth_credentials_store = "file"\\n' | runuser -u runner -- tee ${codexHome}/config.toml >/dev/null`,
    ]),
    loginFile: `${codexHome}/auth.json`,
    linkLifetimeMs: minutes(15),
    prompt(output) {
      const url = firstMatch(output, /(https:\/\/auth\.openai\.com\/codex\/device\S*)/);
      const userCode = firstMatch(output, /^\s*([A-Z0-9]{4}-[A-Z0-9]{5})\s*$/m);
      return url && userCode ? { url, userCode } : null;
    },
  },
  cursor: {
    command: asRunner(cursorConfig, `XDG_CONFIG_HOME=${cursorConfig} NO_OPEN_BROWSER=1 AGENT_CLI_CREDENTIAL_STORE=file`, "agent login"),
    loginFile: `${cursorConfig}/cursor/auth.json`,
    linkLifetimeMs: minutes(24),
    prompt(output) {
      const url = firstMatch(output, /(https:\/\/cursor\.com\/loginDeepControl\?\S+)/);
      return url ? { url, userCode: null } : null;
    },
  },
  grok: {
    command: asRunner(`${CREDS_ROOT}/grok`, `GROK_AUTH_PATH=${grokAuth} GROK_DISABLE_AUTOUPDATER=1 DISABLE_TELEMETRY=1 DISABLE_ERROR_REPORTING=1`, "grok login --device-auth"),
    loginFile: grokAuth,
    linkLifetimeMs: minutes(25),
    prompt(output) {
      const url = firstMatch(output, /(https:\/\/accounts\.x\.ai\/oauth2\/device\?\S+)/);
      const userCode = url ? new URL(url).searchParams.get("user_code") : null;
      return url && userCode ? { url, userCode } : null;
    },
  },
};

export const LOGIN_TIMINGS = {
  promptWithinMs: 60_000,
  exitGraceMs: 60_000,
  expiredExitWindowMs: 120_000,
} as const;

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

export const stripAnsi = (text: string): string => text.replace(ANSI, "");

export const loginPrompt = (provider: ProviderId, output: string): LoginPrompt | null => LOGIN_SPECS[provider].prompt(stripAnsi(output));

const TOKENISH = /[A-Za-z0-9_\-+/=.]{32,}/g;

export const scrubLine = (line: string): string => stripAnsi(line).replace(TOKENISH, "[redacted]").replace(/\s+/g, " ").trim().slice(0, 300);

export const lastLineOf = (output: string): string =>
  stripAnsi(output)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .at(-1) ?? "";

export function stepLogin(provider: ProviderId, login: Login, event: LoginEvent): Login {
  if (login.state !== "starting" && login.state !== "waiting") return login;
  if (event.kind === "cancelled") return { state: "cancelled" };
  if (event.kind === "crashed") return { state: "failed", error: scrubLine(event.error) };
  if (event.kind === "output") {
    if (login.state !== "starting") return login;
    const prompt = loginPrompt(provider, event.text);
    return prompt ? { state: "waiting", ...prompt, expiresAt: new Date(event.at.getTime() + LOGIN_SPECS[provider].linkLifetimeMs) } : login;
  }
  if (event.kind === "tick") {
    if (login.state === "starting") return event.at.getTime() - login.startedAt.getTime() >= LOGIN_TIMINGS.promptWithinMs ? { state: "failed", error: "The sign-in printed no link." } : login;
    return event.at.getTime() >= login.expiresAt.getTime() + LOGIN_TIMINGS.exitGraceMs ? { state: "expired", error: "The sign-in link expired." } : login;
  }
  if (login.state === "starting") return { state: "failed", error: scrubLine(event.lastLine) || `The sign-in exited ${event.code} before it printed a link.` };
  if (event.code === 0) return event.loginFile ? { state: "approved" } : { state: "failed", error: "The sign-in finished but wrote no login file." };
  if (event.at.getTime() >= login.expiresAt.getTime() - LOGIN_TIMINGS.expiredExitWindowMs) return { state: "expired", error: scrubLine(event.lastLine) || "The sign-in link expired." };
  return { state: "failed", error: scrubLine(event.lastLine) || `The sign-in exited ${event.code}.` };
}

export const loginSandboxName = (provider: ProviderId, loginId: string): string => `login_${provider}_${loginId}`;

export const connectLoginKey = (loginId: string): string => `connectLogin:${loginId}`;

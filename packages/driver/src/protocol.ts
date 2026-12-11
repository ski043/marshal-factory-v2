import { API_KEY_LIMITS, HARNESS_IDS, type HarnessId, LLM_TOKEN_PATTERN, type LoginProviderId, SETUP_TOKEN_PATTERN, TurnId } from "@factory/core";
import { ID_MAX, MODEL_MAX, PrRequest, StageReport, TEXT_MAX } from "@factory/events";
import { dirname } from "node:path";
import { z } from "zod";

export const DRIVER_PROTOCOL = 1;
export const FACTORY_ROOT = "/opt/factory";
export const FOLLOW_SEGMENT_MS = 10 * 60_000;
export const START_WAIT_MS = 10_000;

/** Exit codes of `follow`, clear of the shell's 1, 2, 126, 127 and 137. */
export const FOLLOW_EXIT = { finished: 0, paused: 64, lost: 65, notStarted: 66, protocolMismatch: 67 } as const;
export type FollowExit = keyof typeof FOLLOW_EXIT;

export interface BundlePaths {
  dir: string;
  driver: string;
  reportMcp: string;
}

export const bundlePaths = (root: string, sha12: string): BundlePaths => {
  const dir = `${root}/driver/${sha12}`;
  return { dir, driver: `${dir}/driver.mjs`, reportMcp: `${dir}/report-mcp.mjs` };
};

export const rootOfBundle = (driverPath: string) => dirname(dirname(dirname(driverPath)));

export interface TurnPaths {
  dir: string;
  input: string;
  owner: string;
  agentPid: string;
  log: string;
  socket: string;
  control: string;
  err: string;
  acp: string;
  changes: string;
}

export const turnsDir = (root: string) => `${root}/turns`;

export function turnPaths(root: string, turn: TurnId): TurnPaths {
  const dir = `${turnsDir(root)}/${turn}`;
  return {
    dir,
    input: `${dir}/input.json`,
    owner: `${dir}/owner.json`,
    agentPid: `${dir}/agent.pid`,
    log: `${dir}/events.jsonl`,
    socket: `${dir}/report.sock`,
    control: `${dir}/control`,
    err: `${dir}/driver.err`,
    acp: `${dir}/acp.jsonl`,
    changes: `${dir}/changes.json`,
  };
}

export const CREDS_ROOT = "/factory/creds";

export const LOGIN_FILES: { readonly [P in LoginProviderId]: string } = { codex: "auth.json", cursor: "cursor/auth.json", grok: "auth.json" };

const loginFilePath = (credsRoot: string, provider: LoginProviderId) => `${credsRoot}/${provider}/${LOGIN_FILES[provider]}`;

const LOGIN_TEXT_MAX = 64 * 1024;
export const LoginText = z.string().min(1).max(LOGIN_TEXT_MAX);
export const LOGIN_FILE_ABSENT = 3;

/** Runs as the agent's user: the agent owns its creds dir, so root never follows a link it planted there. */
export const readLoginFileCommand = (credsRoot: string, provider: LoginProviderId, user: string | null) =>
  `${user ? `runuser -u ${quote(user)} -- ` : ""}sh -c '[ -f "$1" ] || exit ${LOGIN_FILE_ABSENT}; head -c ${LOGIN_TEXT_MAX + 1} "$1"' sh ${quote(loginFilePath(credsRoot, provider))}`;

export const TurnAuth = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("proxy"), base_url: z.url({ protocol: /^https?$/ }), token: z.string().regex(new RegExp(`^${LLM_TOKEN_PATTERN.source}$`), "expected a turn token") }),
  z.strictObject({ kind: z.literal("api_key"), value: z.string().min(API_KEY_LIMITS.min).max(API_KEY_LIMITS.max) }),
  z.strictObject({ kind: z.literal("file"), text: LoginText }),
  z.strictObject({ kind: z.literal("oauth_token"), value: z.string().max(API_KEY_LIMITS.max).regex(SETUP_TOKEN_PATTERN, "expected a claude setup-token token") }),
]);
export type TurnAuth = z.infer<typeof TurnAuth>;

export const AUTH_KINDS: { readonly [H in HarnessId]: readonly TurnAuth["kind"][] } = {
  claude: ["proxy", "api_key", "oauth_token"],
  codex: ["api_key", "file"],
  cursor: ["api_key", "file"],
  grok: ["api_key", "file"],
};

export const TurnInput = z
  .strictObject({
    protocol: z.literal(DRIVER_PROTOCOL),
    turn_id: TurnId,
    input_id: z.string().min(1).max(ID_MAX),
    prompt: z.string().min(1).max(TEXT_MAX),
    resume: z.strictObject({ session_id: z.string().min(1).max(ID_MAX) }).nullable(),
    cwd: z.string().regex(/^\/workspace\/[\w.-]+$/, "expected /workspace/<name>"),
    model: z.string().min(1).max(MODEL_MAX).nullable(),
    harness: z.enum(HARNESS_IDS),
    auth: TurnAuth,
  })
  .refine((input) => AUTH_KINDS[input.harness].includes(input.auth.kind), { message: "the harness does not take this kind of credential", path: ["auth", "kind"] });
export type TurnInput = z.infer<typeof TurnInput>;

const LOGIN_SECRET_MIN = 20;

export const secretValuesOf = (input: TurnInput): string[] => authSecretValues(input.auth);

export function authSecretValues(auth: TurnAuth): string[] {
  switch (auth.kind) {
    case "proxy":
      return [auth.token];
    case "api_key":
    case "oauth_token":
      return [auth.value];
    case "file":
      return loginFileSecrets(auth.text);
  }
}

function loginFileSecrets(text: string): string[] {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return [text];
  }
  const found: string[] = [];
  const visit = (value: unknown) => {
    if (typeof value === "string") {
      if (value.length >= LOGIN_SECRET_MIN) found.push(value);
    } else if (Array.isArray(value)) value.forEach(visit);
    else if (value !== null && typeof value === "object") Object.values(value).forEach(visit);
  };
  visit(json);
  return found;
}

const controlId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/, "expected a file-name-safe control id");
export { CHANGE_LIMITS, type ChangeLimits } from "@factory/core";

export class ChangeSetRefused extends Error {
  override readonly name = "ChangeSetRefused";
}

export const ChangeSummary = z.union([z.strictObject({ files: z.number().int().nonnegative(), truncated: z.boolean(), contains_base: z.boolean() }), z.strictObject({ refused: z.string().max(2_000) })]);

export const ControlMessage = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("stop"), control_id: controlId, reason: z.enum(["deadline", "job_stopped"]) }),
  z.strictObject({ type: z.literal("cancel"), control_id: controlId }),
  z.strictObject({ type: z.literal("steer"), control_id: controlId, message: z.string().min(1).max(TEXT_MAX) }),
]);
export type ControlMessage = z.infer<typeof ControlMessage>;

export const Owner = z.strictObject({
  pid: z.number().int().positive(),
  start_ticks: z.number().int().nonnegative(),
  boot_id: z.string().min(1),
  protocol: z.number().int(),
  started_at: z.iso.datetime(),
});
export type Owner = z.infer<typeof Owner>;

/** Tool commands start their own groups, so reap also sweeps the agent user's processes. */
export const AgentPid = z.strictObject({ pgid: z.number().int().positive(), uid: z.number().int().positive().nullable() });
export type AgentPid = z.infer<typeof AgentPid>;

const detail = z.string().max(4_000);
export const StartResult = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("started"), pid: z.number().int().positive() }),
  z.strictObject({ kind: z.literal("running"), pid: z.number().int().positive() }),
  z.strictObject({ kind: z.literal("finished") }),
  z.strictObject({ kind: z.literal("lost") }),
  z.strictObject({ kind: z.literal("no_input") }),
  z.strictObject({ kind: z.literal("protocol_mismatch"), detail }),
  z.strictObject({ kind: z.literal("start_failed"), detail }),
]);
export type StartResult = z.infer<typeof StartResult>;

const GroupOutcome = z.enum(["absent", "terminated", "killed"]);
export const ReapResult = z.strictObject({ agent: GroupOutcome, driver: GroupOutcome, strays: z.number().int().nonnegative() });
export type ReapResult = z.infer<typeof ReapResult>;

export const ReportRequest = z.discriminatedUnion("tool", [
  z.strictObject({ tool: z.literal("report_stage"), args: StageReport }),
  z.strictObject({ tool: z.literal("request_pr"), args: PrRequest }),
]);
export type ReportRequest = z.infer<typeof ReportRequest>;
export type ReportReply = { ok: true; seq: number } | { ok: false; error: string };
export const REPORT_REQUEST_MAX_BYTES = 128 * 1024;
export const REPORT_SOCKET_ENV = "FACTORY_REPORT_SOCKET";

const quote = (arg: string) => `'${arg.replaceAll("'", `'\\''`)}'`;

export const driverCommand = (bundle: BundlePaths, ...args: (string | number)[]) => ["node", bundle.driver, ...args.map(String)].map(quote).join(" ");
export const shellQuote = quote;

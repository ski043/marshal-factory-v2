import { z } from "zod";
import { DEFAULT_NO_CI_GRACE_MS } from "./merge-decision";

/** The grants a PR read mints; GitHub's own names stay in packages/github. */
export const READ_GRANTS = ["prRead", "checksRead", "logs"] as const;
export type ReadGrant = (typeof READ_GRANTS)[number];

const MissingPermission = z.strictObject({
  kind: z.literal("missing_permission"),
  grant: z.enum(READ_GRANTS),
  needs: z.array(z.string().max(40)).max(10),
  detail: z.string().max(500),
});
export type MissingPermission = z.infer<typeof MissingPermission>;

/** A read that ran, or one the installation may not make. A missing permission blocks only the reads behind its grant. */
export type Readable<T> = { kind: "read"; value: T } | MissingPermission;

const name = z.string().min(1).max(200);
const FailedCheck = z.strictObject({ name, runId: z.number().int().positive().nullable() });
export type FailedCheck = z.infer<typeof FailedCheck>;

const NAMES_MAX = 50;
export const ChecksAtHead = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("none") }),
  z.strictObject({ kind: z.literal("pending"), names: z.array(name).max(NAMES_MAX) }),
  z.strictObject({ kind: z.literal("failure"), failed: z.array(FailedCheck).max(NAMES_MAX) }),
  z.strictObject({ kind: z.literal("success"), names: z.array(name).max(NAMES_MAX) }),
]);
export type ChecksAtHead = z.infer<typeof ChecksAtHead>;

export const ReadableChecks = z.union([z.strictObject({ kind: z.literal("read"), value: ChecksAtHead }), MissingPermission]);

const sha = z.string().regex(/^[0-9a-f]{40}$/);
export const REVIEW_BODY_MAX = 2_000;
export const PR_FILES_MAX = 300;

/** Everything one read of a PR saw that a decision reads. Stored as pr.observed's payload; its time is the event's. */
export const PrSnapshot = z.strictObject({
  number: z.number().int().positive(),
  state: z.enum(["open", "closed", "merged"]),
  draft: z.boolean(),
  headSha: sha,
  baseRef: name,
  author: name,
  mergedSha: sha.nullable(),
  mergedBy: name.nullable(),
  mergeable: z.enum(["mergeable", "conflicting", "unknown"]),
  checks: ReadableChecks,
  bugbot: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("pending") }),
    z.strictObject({ state: z.literal("reviewed") }),
    z.strictObject({ state: z.literal("failed"), conclusion: name }),
  ]),
  reviews: z
    .array(
      z.strictObject({
        id: z.number().int().positive(),
        by: name,
        human: z.boolean(),
        state: z.enum(["changes_requested", "commented", "approved", "dismissed"]),
        at: z.iso.datetime({ offset: true }),
        body: z.string().max(REVIEW_BODY_MAX),
      }),
    )
    .max(100),
  files: z.array(z.strictObject({ path: z.string().min(1).max(1_000), additions: z.number().int().nonnegative(), deletions: z.number().int().nonnegative() })).max(PR_FILES_MAX),
  filesTruncated: z.boolean(),
});
export type PrSnapshot = z.infer<typeof PrSnapshot>;
export type PrObservation = PrSnapshot & { at: Date };

export interface CheckRunFact {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
}

export interface CommitStatuses {
  totalCount: number;
  statuses: readonly { context: string; state: string }[];
}

/** What GitHub reported on a commit. `required` is read only when nothing reported, so null means "not asked". */
export interface CheckReport {
  runs: readonly CheckRunFact[];
  statuses: CommitStatuses;
  required: readonly string[] | null;
}

const PASSING = new Set(["success", "neutral", "skipped"]);
/** Bugbot concludes neutral when it reviewed and posted findings, success when it found none. */
const BUGBOT_REVIEWED = new Set(["success", "neutral"]);
const isBugbot = (run: CheckRunFact) => /bugbot/i.test(run.name);

export const nothingReported = (report: Pick<CheckReport, "runs" | "statuses">) => report.runs.every(isBugbot) && report.statuses.totalCount === 0;

/**
 * Every check run and commit status at the head, Bugbot's run aside (a port of V1's checkStateOf). Suites never count:
 * a foreign App's suite sits queued with no run. Statuses count only when GitHub lists some, since its combined state
 * reads pending with none. Nothing reported is pending for the grace after the head was first seen and none after it,
 * unless the base requires a check, which keeps it pending.
 */
export function classifyChecks(report: CheckReport, headSeenAt: Date, now: Date, graceMs = DEFAULT_NO_CI_GRACE_MS): ChecksAtHead {
  const checks = [
    ...report.runs.filter((run) => !isBugbot(run)).map((run) => ({ name: run.name, runId: run.id, state: run.status !== "completed" ? "pending" : PASSING.has(run.conclusion ?? "") ? "success" : "failure" })),
    ...(report.statuses.totalCount > 0 ? report.statuses.statuses : []).map((s) => ({ name: s.context, runId: null, state: s.state === "success" ? "success" : s.state === "pending" ? "pending" : "failure" })),
  ];
  const named = (state: string) => [...new Set(checks.filter((c) => c.state === state).map((c) => c.name))].slice(0, NAMES_MAX);
  const failed = checks.filter((c) => c.state === "failure").slice(0, NAMES_MAX);
  if (failed.length > 0) return { kind: "failure", failed: failed.map(({ name, runId }) => ({ name, runId })) };
  if (checks.length === 0) {
    const required = report.required ?? [];
    if (required.length > 0) return { kind: "pending", names: required.slice(0, NAMES_MAX) };
    return now.getTime() - headSeenAt.getTime() >= graceMs ? { kind: "none" } : { kind: "pending", names: [] };
  }
  const pending = named("pending");
  return pending.length > 0 ? { kind: "pending", names: pending } : { kind: "success", names: named("success") };
}

export function bugbotReviewOf(runs: readonly CheckRunFact[]): PrSnapshot["bugbot"] {
  const bugbot = runs.filter(isBugbot);
  if (bugbot.length === 0 || bugbot.some((run) => run.status !== "completed")) return { state: "pending" };
  const failed = bugbot.find((run) => !BUGBOT_REVIEWED.has(run.conclusion ?? ""));
  return failed ? { state: "failed", conclusion: failed.conclusion ?? "no conclusion" } : { state: "reviewed" };
}

/** Keys sorted, so the same values always give the same text whatever order a reader built them in. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined);
    return `{${entries.sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

const FNV_OFFSET = 0xcbf29ce484222325n;
const FNV_PRIME = 0x100000001b3n;
const MASK = 0xffffffffffffffffn;

/** FNV-1a 64 over the canonical snapshot, 16 hex. Pure so the web bundle can import core. `at` is not in a snapshot. */
export function fingerprintOf(snapshot: PrSnapshot): string {
  let hash = FNV_OFFSET;
  for (const byte of new TextEncoder().encode(canonical(snapshot))) hash = ((hash ^ BigInt(byte)) * FNV_PRIME) & MASK;
  return hash.toString(16).padStart(16, "0");
}

/** The card's words for a missing grant, so the board and the setup page say the same thing. */
export const PERMISSION_LABELS: Readonly<Record<string, string>> = {
  contents: "Contents",
  pull_requests: "Pull requests",
  metadata: "Metadata",
  checks: "Checks",
  statuses: "Commit statuses",
  actions: "Actions",
};

const GRANT_LABELS: Readonly<Record<ReadGrant, string>> = { prRead: "Pull requests read", checksRead: "Checks read", logs: "Actions read" };

export function missingPermissionText(missing: Pick<MissingPermission, "grant" | "needs">): string {
  const needs = missing.needs.map((n) => `${PERMISSION_LABELS[n] ?? n} read`);
  const named = GRANT_LABELS[missing.grant];
  const extra = needs.filter((n) => n !== named);
  return extra.length > 0 ? `The App needs ${named} (missing: ${needs.join(", ")})` : `The App needs ${named}`;
}

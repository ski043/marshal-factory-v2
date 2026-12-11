import { z } from "zod";
import { DEFAULT_NO_CI_GRACE_MS } from "./merge-decision";

export const READ_GRANTS = ["prRead", "checksRead", "logs"] as const;
export type ReadGrant = (typeof READ_GRANTS)[number];

const MissingPermission = z.strictObject({
  kind: z.literal("missing_permission"),
  grant: z.enum(READ_GRANTS),
  needs: z.array(z.string().max(40)).max(10),
  detail: z.string().max(500),
});
export type MissingPermission = z.infer<typeof MissingPermission>;

export type Readable<T> = { kind: "read"; value: T } | MissingPermission;

/** What one pr.observed may hold, so a busy PR stays under the event payload cap. Readers clip to these. */
export const SNAPSHOT_LIMITS = { name: 200, path: 300, reviewBody: 1_000, reviews: 50, files: 100 } as const;
/** NUL and lone surrogates, which Postgres jsonb refuses. With the u flag a well-formed pair is one code point, so only lone halves match. */
const UNSTORABLE = /\u0000|\p{Cs}/gu;

/** GitHub text made storable and cut to `max` UTF-16 units, never inside a surrogate pair. */
export function clipText(text: string, max: number): string {
  const clean = text.replace(UNSTORABLE, "");
  if (clean.length <= max) return clean;
  const high = clean.charCodeAt(max - 2);
  const cut = high >= 0xd800 && high <= 0xdbff ? max - 2 : max - 1;
  return `${clean.slice(0, cut)}…`;
}

const name = z.string().min(1).max(SNAPSHOT_LIMITS.name);
const FailedCheck = z.strictObject({ name, runId: z.number().int().positive().nullable() });
export type FailedCheck = z.infer<typeof FailedCheck>;

export const NAMES_MAX = 50;
export const ChecksAtHead = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("none") }),
  z.strictObject({ kind: z.literal("pending"), names: z.array(name).max(NAMES_MAX) }),
  z.strictObject({ kind: z.literal("failure"), failed: z.array(FailedCheck).max(NAMES_MAX) }),
  z.strictObject({ kind: z.literal("success"), names: z.array(name).max(NAMES_MAX) }),
]);
export type ChecksAtHead = z.infer<typeof ChecksAtHead>;

export const ReadableChecks = z.union([z.strictObject({ kind: z.literal("read"), value: ChecksAtHead }), MissingPermission]);

const sha = z.string().regex(/^[0-9a-f]{40}$/);

/** Half the event store's 256 KB payload cap, which counts UTF-8 bytes of the JSON, not UTF-16 units. */
export const SNAPSHOT_MAX_BYTES = 128 * 1024;
const snapshotBytes = (snapshot: unknown) => new TextEncoder().encode(JSON.stringify(snapshot)).length;

/** GitHub's statuses for a file of a pull request. */
export const PR_FILE_STATUSES = ["added", "removed", "modified", "renamed", "copied", "changed", "unchanged"] as const;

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
        body: z.string().max(SNAPSHOT_LIMITS.reviewBody),
      }),
    )
    .max(SNAPSHOT_LIMITS.reviews),
  /** `status` is absent on snapshots read before the factory kept it. */
  files: z
    .array(z.strictObject({ path: z.string().min(1).max(SNAPSHOT_LIMITS.path), status: z.enum(PR_FILE_STATUSES).optional(), additions: z.number().int().nonnegative(), deletions: z.number().int().nonnegative() }))
    .max(SNAPSHOT_LIMITS.files),
  filesTruncated: z.boolean(),
}).refine((snapshot) => snapshotBytes(snapshot) <= SNAPSHOT_MAX_BYTES, `a PR snapshot is at most ${SNAPSHOT_MAX_BYTES} bytes of JSON`);
export type PrSnapshot = z.infer<typeof PrSnapshot>;

/**
 * Drops the newest-last files and the oldest reviews, halving each until the JSON fits. Every other field is bounded
 * well under the budget (50 check names of 200 characters, at most 6 bytes each escaped), so emptying both always fits.
 */
export function fitSnapshot<S extends PrSnapshot>(snapshot: S): S {
  let fit = snapshot;
  while (snapshotBytes(fit) > SNAPSHOT_MAX_BYTES && fit.files.length > 0) fit = { ...fit, files: fit.files.slice(0, Math.floor(fit.files.length / 2)), filesTruncated: true };
  while (snapshotBytes(fit) > SNAPSHOT_MAX_BYTES && fit.reviews.length > 0) fit = { ...fit, reviews: fit.reviews.slice(Math.ceil(fit.reviews.length / 2)) };
  return fit;
}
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

export type CheckState = "pending" | "success" | "failure";

/**
 * Suites never count: a foreign App's suite sits queued with no run. Statuses count only when GitHub lists some, since
 * its combined state reads pending with none.
 */
export function checkFactsOf(report: Pick<CheckReport, "runs" | "statuses">): { name: string; runId: number | null; state: CheckState }[] {
  return [
    ...report.runs.filter((run) => !isBugbot(run)).map((run) => ({ name: run.name, runId: run.id, state: run.status !== "completed" ? "pending" : PASSING.has(run.conclusion ?? "") ? "success" : "failure" }) as const),
    ...(report.statuses.totalCount > 0 ? report.statuses.statuses : []).map((s) => ({ name: s.context, runId: null, state: s.state === "success" ? "success" : s.state === "pending" ? "pending" : "failure" }) as const),
  ];
}

export function classifyChecks(report: CheckReport, headSeenAt: Date, now: Date, graceMs = DEFAULT_NO_CI_GRACE_MS): ChecksAtHead {
  const checks = checkFactsOf(report);
  const named = (state: CheckState) => [...new Set(checks.filter((c) => c.state === state).map((c) => c.name))].slice(0, NAMES_MAX);
  const failing = checks.filter((c) => c.state === "failure");
  const failed = failing.filter((c, i) => failing.findIndex((other) => other.name === c.name) === i).slice(0, NAMES_MAX);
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
  return failed ? { state: "failed", conclusion: clipText(failed.conclusion ?? "", SNAPSHOT_LIMITS.name) || "no conclusion" } : { state: "reviewed" };
}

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

/** 16 hex digits of FNV-1a over the value's canonical JSON. Pure so the web bundle can import core. */
export function hashOf(value: unknown): string {
  let hash = FNV_OFFSET;
  for (const byte of new TextEncoder().encode(canonical(value))) hash = ((hash ^ BigInt(byte)) * FNV_PRIME) & MASK;
  return hash.toString(16).padStart(16, "0");
}

export const fingerprintOf = (snapshot: PrSnapshot): string => hashOf(snapshot);

export const PERMISSION_LABELS: Readonly<Record<string, string>> = {
  contents: "Contents",
  pull_requests: "Pull requests",
  metadata: "Metadata",
  checks: "Checks",
  statuses: "Commit statuses",
  actions: "Actions",
  issues: "Issues",
};

const GRANT_LABELS: Readonly<Record<ReadGrant, string>> = { prRead: "Pull requests read", checksRead: "Checks read", logs: "Actions read" };

/** What the installation lacks, by the setup page's names; the grant's own name only when GitHub did not say. */
export function missingPermissionText(missing: Pick<MissingPermission, "grant" | "needs">): string {
  const needs = missing.needs.map((n) => `${PERMISSION_LABELS[n] ?? n} read`);
  return `The App needs ${needs.length > 0 ? needs.join(" and ") : GRANT_LABELS[missing.grant]}`;
}

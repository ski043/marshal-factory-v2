import { runLifetimeMs, TASK_TIMEOUT_SECONDS } from "./dispatch";

export const SWEEP = {
  unownedGraceMs: 10 * 60_000,
  jobPrefix: "fx-",
  buildPrefix: "base_",
  warmBuildPrefix: "warm_",
  loginPrefix: "login_",
  checksPrefix: "chk-",
  loginKeepMs: (TASK_TIMEOUT_SECONDS.connectLogin + 5 * 60) * 1_000,
  /** A runChecks run creates its sandbox, so once the sandbox is older than the run can last, no run uses it. */
  checksKeepMs: runLifetimeMs("runChecks"),
} as const;

export type SandboxOwner =
  | { kind: "none" }
  | { kind: "attempt"; current: false; keepUntil: Date | null }
  | { kind: "attempt"; current: true; attached: string | null; terminal: boolean }
  | { kind: "build"; building: boolean }
  | { kind: "checks"; finished: boolean };

export interface SweepCandidate {
  id: string;
  name: string | null;
  createdAt: Date;
}

export const SWEEP_REASONS = ["orphan", "earlier_attempt", "unrecorded", "build_settled", "login_over", "checks_over"] as const;
export type SweepReason = (typeof SWEEP_REASONS)[number];

export type SweepDecision = { sweep: false } | { sweep: true; reason: SweepReason };

const KEEP: SweepDecision = { sweep: false };
const sweep = (reason: SweepReason): SweepDecision => ({ sweep: true, reason });

export function sweepDecision(sandbox: SweepCandidate, owner: SandboxOwner, now: Date): SweepDecision {
  const age = now.getTime() - sandbox.createdAt.getTime();
  if (age < SWEEP.unownedGraceMs || sandbox.name === null) return KEEP;
  if (sandbox.name.startsWith(SWEEP.jobPrefix)) {
    if (owner.kind === "none") return sweep("orphan");
    if (owner.kind === "attempt" && !owner.current) return owner.keepUntil && now < owner.keepUntil ? KEEP : sweep("earlier_attempt");
    // A run cancelled between create and sandbox.attached leaves a sandbox no fact names; once the job is over, nothing will.
    if (owner.kind === "attempt" && owner.terminal && owner.attached !== sandbox.id) return sweep("unrecorded");
    return KEEP;
  }
  if (sandbox.name.startsWith(SWEEP.loginPrefix)) return age >= SWEEP.loginKeepMs ? sweep("login_over") : KEEP;
  if (sandbox.name.startsWith(SWEEP.buildPrefix) || sandbox.name.startsWith(SWEEP.warmBuildPrefix)) return owner.kind === "build" && owner.building ? KEEP : sweep("build_settled");
  // A run creates its sandbox before the reactor records checks.started, so a sandbox no fact names yet may still be in use.
  if (sandbox.name.startsWith(SWEEP.checksPrefix)) return (owner.kind === "checks" && owner.finished) || age >= SWEEP.checksKeepMs ? sweep("checks_over") : KEEP;
  return KEEP;
}

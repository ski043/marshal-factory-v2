import { TASK_TIMEOUT_SECONDS } from "./dispatch";

export const SWEEP = { unownedGraceMs: 10 * 60_000, jobPrefix: "fx-", buildPrefix: "base_", loginPrefix: "login_", loginKeepMs: (TASK_TIMEOUT_SECONDS.connectLogin + 5 * 60) * 1_000 } as const;

export type SandboxOwner =
  | { kind: "none" }
  | { kind: "attempt"; current: false; keepUntil: Date | null }
  | { kind: "attempt"; current: true; attached: string | null; terminal: boolean }
  | { kind: "build"; building: boolean };

export interface SweepCandidate {
  id: string;
  name: string | null;
  createdAt: Date;
}

export type SweepReason = "orphan" | "earlier_attempt" | "unrecorded" | "build_settled" | "login_over";

export type SweepDecision = { sweep: false } | { sweep: true; reason: SweepReason };

const KEEP: SweepDecision = { sweep: false };
const sweep = (reason: SweepReason): SweepDecision => ({ sweep: true, reason });

export function sweepDecision(sandbox: SweepCandidate, owner: SandboxOwner, now: Date): SweepDecision {
  if (now.getTime() - sandbox.createdAt.getTime() < SWEEP.unownedGraceMs || sandbox.name === null) return KEEP;
  if (sandbox.name.startsWith(SWEEP.jobPrefix)) {
    if (owner.kind === "none") return sweep("orphan");
    if (owner.kind === "attempt" && !owner.current) return owner.keepUntil && now < owner.keepUntil ? KEEP : sweep("earlier_attempt");
    // A run cancelled between create and sandbox.attached leaves a sandbox no fact names; once the job is over, nothing will.
    if (owner.kind === "attempt" && owner.terminal && owner.attached !== sandbox.id) return sweep("unrecorded");
    return KEEP;
  }
  if (sandbox.name.startsWith(SWEEP.loginPrefix)) return now.getTime() - sandbox.createdAt.getTime() >= SWEEP.loginKeepMs ? sweep("login_over") : KEEP;
  if (sandbox.name.startsWith(SWEEP.buildPrefix)) return owner.kind === "build" && owner.building ? KEEP : sweep("build_settled");
  return KEEP;
}

export const SWEEP = { unownedGraceMs: 10 * 60_000, jobPrefix: "fx-", buildPrefix: "base_" } as const;

/**
 * `attached`: the sandbox id the attempt recorded, if any; `terminal`: the job is failed or merged. `keepUntil`: an earlier
 * attempt's kept window, from the retry that ended it, or null when nothing kept it.
 */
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

export type SweepReason = "orphan" | "earlier_attempt" | "unrecorded" | "build_settled";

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
  if (sandbox.name.startsWith(SWEEP.buildPrefix)) return owner.kind === "build" && owner.building ? KEEP : sweep("build_settled");
  return KEEP;
}

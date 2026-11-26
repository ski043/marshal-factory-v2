export const SWEEP = { minAgeMs: 10 * 60_000, jobPrefix: "fx-", buildPrefix: "base_" } as const;

/** What the database says about the row a sandbox's name points at. */
export type SandboxOwner = { kind: "none" } | { kind: "attempt"; current: boolean } | { kind: "build"; building: boolean };

export interface SweepCandidate {
  name: string | null;
  createdAt: Date;
}

export type SweepReason = "orphan" | "earlier_attempt" | "build_settled";

export type SweepDecision = { sweep: false } | { sweep: true; reason: SweepReason };

const KEEP: SweepDecision = { sweep: false };
const sweep = (reason: SweepReason): SweepDecision => ({ sweep: true, reason });

/**
 * The orphan sweep. A young sandbox is never swept: its row may not be committed yet.
 * The sandboxes of live jobs belong to the reactor's release, so an attempt that is current keeps its sandbox here.
 */
export function sweepDecision(sandbox: SweepCandidate, owner: SandboxOwner, now: Date): SweepDecision {
  if (now.getTime() - sandbox.createdAt.getTime() < SWEEP.minAgeMs || sandbox.name === null) return KEEP;
  if (sandbox.name.startsWith(SWEEP.jobPrefix)) {
    if (owner.kind === "none") return sweep("orphan");
    if (owner.kind === "attempt" && !owner.current) return sweep("earlier_attempt");
    return KEEP;
  }
  if (sandbox.name.startsWith(SWEEP.buildPrefix)) return owner.kind === "build" && owner.building ? KEEP : sweep("build_settled");
  return KEEP;
}

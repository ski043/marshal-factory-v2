/** The task-side kill matrix: every point where a run can die, in the order a run reaches them. */
export const CRASH_POINTS = [
  "after-reserve",
  "after-create",
  "after-attach",
  "after-prepare",
  "after-input",
  "after-turn-started",
  "after-driver-start",
  "ingest-before-commit",
  "ingest-after-commit",
  "after-finished-ingested",
  "after-turn-ended",
  "after-pr-start",
] as const;
export type CrashPoint = (typeof CRASH_POINTS)[number];

/** `lines` is the batch's first and last seq at the two ingest points. */
export type CrashHook = (point: CrashPoint, lines?: { from: number; to: number }) => void | Promise<void>;

export const noCrash: CrashHook = () => {};

/**
 * `<point>[@seq<N>]`: SIGKILLs this process at the point, at an ingest point only for the batch
 * that holds seq N. That batch commits once, so a retry or a revive passes the point alive.
 */
export function selfKillAt(spec: string): CrashHook {
  const match = /^([a-z-]+)(?:@seq(\d+))?$/.exec(spec);
  const point = CRASH_POINTS.find((p) => p === match?.[1]);
  if (!match || !point) throw new Error(`crashAt ${JSON.stringify(spec)} is not <point>[@seq<N>] with a point in CRASH_POINTS`);
  const seq = match[2] === undefined ? null : Number(match[2]);
  return (at, lines) => {
    if (at !== point) return;
    if (seq !== null && (!lines || seq < lines.from || seq > lines.to)) return;
    console.error(JSON.stringify({ level: "warn", msg: "crashAt: SIGKILL", point, lines }));
    process.kill(process.pid, "SIGKILL");
  };
}

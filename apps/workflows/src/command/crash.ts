/** `before-exec` is the contract's `after-upload`: the text travels in the exec, so nothing is uploaded. */
export const COMMAND_CRASH_POINTS = ["before-exec", "after-output-commit", "after-exit"] as const;
export type CommandCrashPoint = (typeof COMMAND_CRASH_POINTS)[number];

/** The chunks one commit stored: seq `from` up to but not including `to`. */
export interface OutputBatch {
  from: number;
  to: number;
}

export type CommandCrashHook = (point: CommandCrashPoint, batch?: OutputBatch) => void | Promise<void>;

export const noCommandCrash: CommandCrashHook = () => {};

export type CommandSelfKill = { point: "before-exec" | "after-exit"; chunks: null } | { point: "after-output-commit"; chunks: number };

export function parseCommandKill(spec: string): CommandSelfKill {
  const match = /^([a-z-]+)(?:@seq([1-9]\d*))?$/.exec(spec);
  const chunks = match?.[2] === undefined ? null : Number(match[2]);
  if (match?.[1] === "after-output-commit" && chunks !== null) return { point: "after-output-commit", chunks };
  if ((match?.[1] === "before-exec" || match?.[1] === "after-exit") && chunks === null) return { point: match[1], chunks };
  throw new Error(`crashAt ${JSON.stringify(spec)} must be before-exec, after-exit or after-output-commit@seq<N>, N >= 1`);
}

/** `after-output-commit@seq3` dies after the commit that stores the third chunk, so three chunks are stored. The run is never retried. */
export function commandKillAt(kill: CommandSelfKill): CommandCrashHook {
  return (at, batch) => {
    if (at !== kill.point) return;
    if (kill.chunks !== null && (!batch || batch.from >= kill.chunks || batch.to < kill.chunks)) return;
    console.error(JSON.stringify({ level: "warn", msg: "crashAt: SIGKILL", point: at, batch }));
    process.kill(process.pid, "SIGKILL");
  };
}

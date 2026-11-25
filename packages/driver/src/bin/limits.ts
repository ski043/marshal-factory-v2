const MiB = 1024 * 1024;

export const TURN_LIMITS = {
  reports: 50,
  logLines: 20_000,
  logBytes: 32 * MiB,
  reportConnections: 16,
  acpLineBytes: 16 * MiB,
  agentTasks: 4096,
  agentFileBytes: 1024 * MiB,
  agentOpenFiles: 8192,
} as const;

const RLIMITS = {
  nproc: { row: "Max processes", target: TURN_LIMITS.agentTasks },
  fsize: { row: "Max file size", target: TURN_LIMITS.agentFileBytes },
  nofile: { row: "Max open files", target: TURN_LIMITS.agentOpenFiles },
} as const;

export type AgentLimits = { readonly [K in keyof typeof RLIMITS]: number };

/**
 * The turn's targets, cut to the hard limits in `procLimits` (a `/proc/<pid>/limits`): the agent
 * runs prlimit as `runner`, which may lower a hard limit but never raise one.
 */
export function agentLimits(procLimits: string): AgentLimits {
  const hardOf = (row: string) => new RegExp(`^${row}\\s+\\S+\\s+(\\d+)\\s`, "m").exec(procLimits)?.[1];
  const limit = ({ row, target }: { row: string; target: number }) => Math.min(target, Number(hardOf(row) ?? Number.POSITIVE_INFINITY));
  return { nproc: limit(RLIMITS.nproc), fsize: limit(RLIMITS.fsize), nofile: limit(RLIMITS.nofile) };
}

export const prlimitArgs = (limits: AgentLimits) => Object.entries(limits).map(([name, n]) => `--${name}=${n}:${n}`);

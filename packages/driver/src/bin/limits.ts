const MiB = 1024 * 1024;

export const TURN_LIMITS = {
  reports: 50,
  logLines: 20_000,
  logBytes: 32 * MiB,
  reportConnections: 16,
  acpLineBytes: 16 * MiB,
  agentTasks: 1024,
  agentFileBytes: 1024 * MiB,
  agentOpenFiles: 8192,
} as const;

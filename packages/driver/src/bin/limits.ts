const MiB = 1024 * 1024;

/** What one turn may use. A real Claude turn on the demo repo wrote a few hundred log lines and a handful of reports. */
export const TURN_LIMITS = {
  reports: 50,
  logLines: 20_000,
  logBytes: 32 * MiB,
  reportConnections: 16,
  acpLineBytes: 16 * MiB,
  /** RLIMIT_NPROC counts the agent user's threads, and one Node process runs about a dozen. */
  agentTasks: 1024,
  agentFileBytes: 1024 * MiB,
  agentOpenFiles: 8192,
} as const;

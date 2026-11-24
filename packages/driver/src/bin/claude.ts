export type HarnessProfile = {
  harness: "claude";
  command: readonly string[];
  env: Readonly<Record<string, string>>;
  /** Null keeps the agent's default mode. */
  modeAfterNew: string | null;
  /** Null runs the agent as the driver's own user. */
  user: string | null;
  cancelGraceMs: number;
};

export const CLAUDE: HarnessProfile = {
  harness: "claude",
  command: ["claude-agent-acp"],
  env: { IS_SANDBOX: "1" },
  modeAfterNew: "bypassPermissions",
  user: "runner",
  cancelGraceMs: 30_000,
};

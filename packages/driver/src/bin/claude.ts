export type HarnessProfile = {
  harness: "claude";
  command: readonly string[];
  env: Readonly<Record<string, string>>;
  /** Set right after session/new. Null keeps the agent's default mode. */
  modeAfterNew: string | null;
  /** The unprivileged user the agent runs as. Null runs it as the driver's own user. */
  user: string | null;
};

export const CLAUDE: HarnessProfile = {
  harness: "claude",
  command: ["claude-agent-acp"],
  env: { IS_SANDBOX: "1" },
  modeAfterNew: "bypassPermissions",
  user: "runner",
};

import { z } from "zod";
import type { TurnId } from "./ids";

export const COMMAND_LIMITS = { textMax: 2_000, wallMs: 120_000, outputBytes: 256 * 1_024, chunkBytes: 4_096 } as const;

export const CommandId = z
  .string()
  .regex(/^cmd_[a-z2-7]{24}$/)
  .brand<"CommandId">();
export type CommandId = z.infer<typeof CommandId>;

export type CommandOutcome = "ok" | "exit_nonzero" | "timeout" | "lost" | "refused";

export type CommandFact =
  | { kind: "turn_requested"; turn: TurnId }
  | { kind: "pr_settled"; turn: TurnId; failure: string | null }
  | { kind: "command_requested"; id: CommandId; text: string; by: string }
  | { kind: "command_ended"; id: CommandId; outcome: CommandOutcome; exitCode: number | null };

export interface EndedCommand {
  id: CommandId;
  text: string;
  by: string;
  outcome: CommandOutcome;
  exitCode: number | null;
}

export interface CommandsView {
  open: boolean;
  unpushed: readonly EndedCommand[];
}

export const NO_COMMANDS: CommandsView = { open: false, unpushed: [] };

export function commandsOf(facts: readonly CommandFact[]): CommandsView {
  const requested = new Map<CommandId, { text: string; by: string }>();
  const ended: { command: EndedCommand; at: number }[] = [];
  const turns: { turn: TurnId; at: number }[] = [];
  const pushedBy = new Set<TurnId>();
  facts.forEach((fact, at) => {
    switch (fact.kind) {
      case "turn_requested":
        turns.push({ turn: fact.turn, at });
        return;
      case "pr_settled":
        if (fact.failure === null || fact.failure === "no_changes") pushedBy.add(fact.turn);
        return;
      case "command_requested":
        requested.set(fact.id, { text: fact.text, by: fact.by });
        return;
      case "command_ended": {
        const asked = requested.get(fact.id);
        requested.delete(fact.id);
        if (asked) ended.push({ command: { id: fact.id, ...asked, outcome: fact.outcome, exitCode: fact.exitCode }, at });
        return;
      }
    }
  });
  const pushed = (end: number) => turns.some((t) => t.at > end && pushedBy.has(t.turn));
  return {
    open: requested.size > 0,
    unpushed: ended.filter((e) => !pushed(e.at)).map((e) => e.command),
  };
}

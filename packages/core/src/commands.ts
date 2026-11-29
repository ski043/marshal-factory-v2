import { z } from "zod";

export const COMMAND_LIMITS = { textMax: 2_000, wallMs: 120_000, outputBytes: 256 * 1_024, chunkBytes: 4_096 } as const;

/** `cmd_` and 24 base32 of a sha256, so a command stream `command:<job>#<attempt>:<id>` parses from its end. */
export const CommandId = z
  .string()
  .regex(/^cmd_[a-z2-7]{24}$/)
  .brand<"CommandId">();
export type CommandId = z.infer<typeof CommandId>;

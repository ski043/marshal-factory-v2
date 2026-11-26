import { type Question, QuestionId, TurnId } from "@factory/core";
import { z } from "zod";

/** jobs.question as stored. */
export const QuestionRow = z.strictObject({
  id: QuestionId,
  source: z.enum(["agent", "factory"]),
  text: z.string(),
  options: z.array(z.string()).max(3),
  turn: TurnId,
  asked_at: z.iso.datetime({ offset: true }),
});
export type QuestionRow = z.infer<typeof QuestionRow>;

export const questionRow = (q: Question): QuestionRow => ({ id: q.id, source: q.source, text: q.text, options: [...q.options], turn: q.turn, asked_at: q.askedAt.toISOString() });

export function questionOf(row: unknown): Question | null {
  if (row === null || row === undefined) return null;
  const { asked_at, ...q } = QuestionRow.parse(row);
  return { ...q, askedAt: new Date(asked_at) };
}

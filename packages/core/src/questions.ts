import { z } from "zod";
import type { TurnId } from "./ids";

/** `q:<turn>:<seq>` for an agent question (its stage.reported row), `q:<turn>:pr` for the factory's question after a PR result. */
export const QuestionId = z
  .string()
  .regex(/^q:[A-Za-z0-9][A-Za-z0-9_.-]{0,199}:(?:\d+|pr)$/, "expected q:<turn>:<seq> or q:<turn>:pr")
  .brand<"QuestionId">();
export type QuestionId = z.infer<typeof QuestionId>;

export const agentQuestionId = (turn: TurnId, seq: number): QuestionId => QuestionId.parse(`q:${turn}:${seq}`);
export const factoryQuestionId = (turn: TurnId): QuestionId => QuestionId.parse(`q:${turn}:pr`);

export interface Question {
  id: QuestionId;
  source: "agent" | "factory";
  text: string;
  /** 2 or 3 for the agent; [] for the factory, which takes free text only. */
  options: readonly string[];
  turn: TurnId;
  askedAt: Date;
}

export const ANSWER_TEXT_MAX = 4_000;

export interface Answer {
  questionId: QuestionId;
  /** 0-based index into the question's options, or null for a free-text answer. */
  option: number | null;
  text: string;
  by: string;
}

/** The answer as one line a person reads: the option's label, then the note. */
export function answerText(question: Pick<Question, "options">, answer: Pick<Answer, "option" | "text">): string {
  const label = answer.option === null ? null : (question.options[answer.option] ?? `option ${answer.option + 1}`);
  return [label, answer.text.trim()].filter(Boolean).join(": ");
}

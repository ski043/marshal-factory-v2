import { z } from "zod";
import type { TurnId } from "./ids";
import { clipText } from "./pr-view";

export const QuestionId = z
  .string()
  .regex(/^q:[A-Za-z0-9][A-Za-z0-9_.-]{0,199}:(?:\d+|pr)$/, "expected q:<turn>:<seq> or q:<turn>:pr")
  .brand<"QuestionId">();
export type QuestionId = z.infer<typeof QuestionId>;

export const agentQuestionId = (turn: TurnId, seq: number): QuestionId => QuestionId.parse(`q:${turn}:${seq}`);
export const factoryQuestionId = (turn: TurnId): QuestionId => QuestionId.parse(`q:${turn}:pr`);
export const turnOfQuestion = (id: QuestionId): TurnId => id.slice(2, id.lastIndexOf(":")) as TurnId;

export interface Question {
  id: QuestionId;
  source: "agent" | "factory";
  text: string;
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

export function answerText(question: Pick<Question, "options">, answer: Pick<Answer, "option" | "text">): string {
  const label = answer.option === null ? null : (question.options[answer.option] ?? `option ${answer.option + 1}`);
  return [label, answer.text.trim()].filter(Boolean).join(": ");
}

const clipAnswer = (text: string) => clipText(text.trim(), ANSWER_TEXT_MAX);

const OPTION_NUMBER = /^(\d{1,2})[.):]?(?:\s+(.*))?$/;

/**
 * Reads a reply written as text, such as an issue comment. Quoted lines (`>`) are dropped first. A first line of
 * `2`, `2.` or `2) with a note` picks option 2, and a first line equal to an option's label picks that option, ignoring
 * case. Anything else is a free-text answer.
 */
export function parseAnswer(question: Pick<Question, "options">, body: string): Pick<Answer, "option" | "text"> {
  const lines = body.split(/\r?\n/).filter((line) => !line.trimStart().startsWith(">"));
  const first = lines.findIndex((line) => line.trim() !== "");
  if (first === -1) return { option: null, text: "" };
  const head = lines[first]!.trim();
  const rest = (...extra: string[]) => clipAnswer([...extra, ...lines.slice(first + 1)].join("\n"));
  const numbered = OPTION_NUMBER.exec(head);
  const n = numbered ? Number(numbered[1]) : 0;
  if (numbered && n >= 1 && n <= question.options.length) return { option: n - 1, text: rest(numbered[2] ?? "") };
  const labeled = question.options.findIndex((option) => option.trim().toLowerCase() === head.toLowerCase());
  if (labeled !== -1) return { option: labeled, text: rest() };
  return { option: null, text: clipAnswer(lines.slice(first).join("\n")) };
}

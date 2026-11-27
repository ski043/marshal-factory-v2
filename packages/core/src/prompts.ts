import type { Answer, Question } from "./questions";
import type { TurnKind } from "./turns";

const PREAMBLE = [
  "You are working for the software factory in this checkout. Work autonomously: nobody reads this thread, so never ask here.",
  "The factory's tools are report_stage and request_pr (load them with ToolSearch if you don't see them).",
  "Call report_stage at every stage change: investigating, implementing, verifying. If you are blocked, report waiting with a question and 2 or 3 options, then end your turn.",
  "When the work is done and its checks pass, call request_pr once with a title and a body, then end your turn.",
].join("\n");

const OPENERS: { readonly [K in TurnKind]: string } = {
  start: "The task:",
  answer: "The owner answered your question:",
  steer: "The owner adds this direction:",
  ci_fix: "CI failed on your pull request. Fix it:",
  conflict: "Your branch conflicts with the base. Resolve it:",
  changes: "A reviewer asked for changes:",
  nudge: "Continue the task:",
  handback: "The owner hands the job back to you:",
};

export function turnPrompt(kind: TurnKind, task: string): string {
  return `${PREAMBLE}\n\n${OPENERS[kind]}\n${task}`;
}

export const ORIGIN_TASK_MAX = 4_000;

export interface TurnOrigin {
  task: string;
  branch: string;
}

type AskedQuestion = Pick<Question, "source" | "text" | "options">;
type GivenAnswer = Pick<Answer, "option" | "text">;

export type PromptInput = { kind: "steer"; message: string; job: TurnOrigin } | { kind: "answer"; question: AskedQuestion; answer: GivenAnswer; job: TurnOrigin };

/** Quoting adds two characters per line, so a newline-heavy message is bounded after quoting, not before. */
export const QUOTED_MESSAGE_MAX = 6_000;
const QUOTED_TASK_MAX = ORIGIN_TASK_MAX + 1_000;

const cut = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "")}…`);

export function composeTurnPrompt(input: PromptInput): string {
  switch (input.kind) {
    case "steer":
      return `${cut(steerPrompt([input.message]), QUOTED_MESSAGE_MAX)}\n\n${originBlock(input.job)}`;
    case "answer":
      return `${answerBlock(input.question, input.answer)}\n\n${originBlock(input.job)}\n${ANSWER_CLOSING}`;
  }
}

const quote = (text: string) => text.trim().replace(/^/gm, "> ");

const STEER_FRAME = [
  "The owner sent you a message while you were working. Your last step was interrupted only so this message could reach you: it was not a refusal, and nobody asked you to stop.",
  "Apply the message and continue your task from where you were, redoing any step that was cut off. Do not report waiting because of the interruption.",
].join("\n");

export function steerPrompt(messages: readonly string[]): string {
  const block = messages.length === 1 ? ["The owner's message:", quote(messages[0] as string)] : ["The owner's messages, in the order they were sent:", messages.map(quote).join("\n\n")];
  return [STEER_FRAME, "", ...block].join("\n");
}

const ANSWER_CLOSING = [
  "Treat the answer as the spec, restart at triage, and report every stage.",
  "If the answer still is not enough, report waiting with one more concrete question.",
].join("\n");

function answerBlock(question: AskedQuestion, answer: GivenAnswer): string {
  const note = answer.text.trim();
  if (question.source === "factory") {
    return ["The factory could not open your pull request:", quote(question.text), "The owner's answer:", quote(note)].join("\n");
  }
  const offered = question.options.map((option, i) => `${i + 1}. ${option}`).join("  ");
  const chosen = answer.option === null ? "Answer:" : `Answer: option ${answer.option + 1} (${question.options[answer.option] ?? "unknown"})${note ? ", with this note:" : "."}`;
  return ["Your question:", quote(question.text), `Options you offered: ${offered}`, chosen, ...(note ? [quote(note)] : [])].join("\n");
}

function originBlock(job: TurnOrigin): string {
  return [
    "This continues an earlier turn of the same job. If you do not remember that turn, here is where the job stands.",
    "The job's task was:",
    cut(cut(job.task, ORIGIN_TASK_MAX).replace(/^/gm, "> "), QUOTED_TASK_MAX),
    `Earlier turns worked in this checkout, and the factory opens the pull request from branch ${job.branch}. Read git status and git log first to see what they did.`,
  ].join("\n");
}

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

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

export type PromptInput = { kind: "steer"; message: string; job: TurnOrigin };

/** The body of a later turn. It ends with the job's origin, so an agent whose session could not be loaded still has what it needs. */
export function composeTurnPrompt(input: PromptInput): string {
  return `${input.message}\n\n${originBlock(input.job)}`;
}

function originBlock(job: TurnOrigin): string {
  const task = job.task.length > ORIGIN_TASK_MAX ? `${job.task.slice(0, ORIGIN_TASK_MAX - 1)}…` : job.task;
  return [
    "This continues an earlier turn of the same job. If you do not remember that turn, here is where the job stands.",
    "The job's task was:",
    task.replace(/^/gm, "> "),
    `Earlier turns worked in this checkout, and the factory opens the pull request from branch ${job.branch}. Read git status and git log first to see what they did.`,
  ].join("\n");
}

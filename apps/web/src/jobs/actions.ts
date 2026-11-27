"use server";

import { TurnId } from "@factory/core";
import { revivalDecision, reviveTurn, turnHome } from "@factory/db";
import { redirect } from "next/navigation";
import { jobPath } from "./paths";
import { retryPr as retry } from "./retry-pr";
import { capacityError, capacityFor, maxRunningJobs, NewJobForm, startJob } from "./start-job";
import { requireOwner } from "../owner";
import { db, demoRepo, tasks } from "../services";

export type ActionState = { error: string | null };

const log = (msg: string, fields: Record<string, unknown>) => console.error(JSON.stringify({ level: "warn", component: "web", msg, ...fields }));

export async function createJob(_previous: ActionState, form: FormData): Promise<ActionState> {
  const owner = await requireOwner();
  const draft = NewJobForm.safeParse({ submissionId: form.get("submissionId"), task: form.get("task") });
  if (!draft.success) return { error: draft.error.issues[0]?.message ?? "The form is incomplete." };
  const started = await startJob({ db: db().db, tasks, repo: demoRepo(), maxRunning: maxRunningJobs(process.env), log }, owner, draft.data);
  if (started.kind === "at_capacity") return { error: capacityError(started) };
  redirect(jobPath(started.claimed.job));
}

export async function resumeTurn(_previous: ActionState, form: FormData): Promise<ActionState> {
  await requireOwner();
  const turn = TurnId.safeParse(form.get("turn"));
  if (!turn.success) return { error: "No turn to resume." };
  const full = await capacityFor(db().db, (await turnHome(db().db, turn.data)).job, maxRunningJobs(process.env));
  if (full) return { error: capacityError(full) };
  const result = await reviveTurn(db().db, await tasks(), turn.data);
  return { error: result === "done" ? "This turn has already ended." : null };
}

export async function canResume(turnId: string): Promise<boolean> {
  await requireOwner();
  const turn = TurnId.safeParse(turnId);
  if (!turn.success) return false;
  return (await revivalDecision(db().db, await tasks(), turn.data)).kind === "dispatch";
}

export async function retryPr(_previous: ActionState, form: FormData): Promise<ActionState> {
  const owner = await requireOwner();
  const turn = TurnId.safeParse(form.get("turn"));
  if (!turn.success) return { error: "No turn to retry." };
  try {
    const result = await retry({ db: db().db, tasks }, turn.data, owner.githubLogin);
    return { error: result.kind === "refused" ? result.reason : null };
  } catch (error) {
    log("retryPr failed", { turn: turn.data, error: error instanceof Error ? error.message : String(error) });
    return { error: "Retry PR could not reach Render or the database. Try again in a minute." };
  }
}

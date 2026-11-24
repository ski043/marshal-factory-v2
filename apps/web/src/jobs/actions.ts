"use server";

import { TurnId } from "@factory/core";
import { revivalOf, reviveTurn } from "@factory/db";
import { redirect } from "next/navigation";
import { jobPath, NewJobForm, startJob } from "./start-job";
import { requireOwner } from "../owner";
import { db, demoRepo, tasks } from "../services";

export type ActionState = { error: string | null };

const log = (msg: string, fields: Record<string, unknown>) => console.error(JSON.stringify({ level: "warn", component: "web", msg, ...fields }));

export async function createJob(_previous: ActionState, form: FormData): Promise<ActionState> {
  const owner = await requireOwner();
  const draft = NewJobForm.safeParse({ submissionId: form.get("submissionId"), task: form.get("task") });
  if (!draft.success) return { error: draft.error.issues[0]?.message ?? "The form is incomplete." };
  const claimed = await startJob({ db: db().db, tasks, repo: demoRepo(), log }, owner, draft.data);
  redirect(jobPath(claimed.job));
}

export async function resumeTurn(_previous: ActionState, form: FormData): Promise<ActionState> {
  await requireOwner();
  const turn = TurnId.safeParse(form.get("turn"));
  if (!turn.success) return { error: "No turn to resume." };
  const result = await reviveTurn(db().db, await tasks(), turn.data);
  return { error: result === "done" ? "This turn has already ended." : null };
}

/** Whether Resume should show: the turn has not ended, and its last run is gone (decideRevive). */
export async function canResume(turnId: string): Promise<boolean> {
  await requireOwner();
  const turn = TurnId.safeParse(turnId);
  if (!turn.success) return false;
  return (await revivalOf(db().db, await tasks(), turn.data)).kind === "dispatch";
}

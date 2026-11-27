"use server";

import { maxRunningJobs, TurnId } from "@factory/core";
import { redirect } from "next/navigation";
import { jobPath } from "./paths";
import { retryPr as retry } from "./retry-pr";
import { NewJobForm, startJob } from "./start-job";
import { requireOwner } from "../owner";
import { db, demoRepo, tasks } from "../services";

export type ActionState = { error: string | null };

const log = (msg: string, fields: Record<string, unknown>) => console.error(JSON.stringify({ level: "warn", component: "web", msg, ...fields }));

export async function createJob(_previous: ActionState, form: FormData): Promise<ActionState> {
  const owner = await requireOwner();
  const draft = NewJobForm.safeParse({ submissionId: form.get("submissionId"), task: form.get("task") });
  if (!draft.success) return { error: draft.error.issues[0]?.message ?? "The form is incomplete." };
  const claimed = await startJob({ db: db().db, tasks, repo: demoRepo(), maxRunning: maxRunningJobs(process.env), log }, owner, draft.data);
  redirect(jobPath(claimed.job));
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

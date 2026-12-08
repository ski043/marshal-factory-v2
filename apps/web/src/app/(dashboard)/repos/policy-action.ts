"use server";

import { type JobId, RepoFullName, RepoPolicy } from "@factory/core";
import { jobsAwaitingMerge, jobsWaitingForSlot, kickJobs, loadSettings, setRepoPolicy } from "@factory/db";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireCan } from "../../../principal";
import { db, tasks } from "../../../services";
import { REPOS_PATH } from "./result";

export type RepoPolicyState = { kind: "idle" } | { kind: "saved" } | { kind: "unchanged" } | { kind: "error"; message: string };

const PolicyForm = z.object({ repo: RepoFullName, requestId: z.uuid() });

const policyOf = (form: FormData) =>
  RepoPolicy.safeParse({
    autonomy: form.get("autonomy"),
    maxRunning: form.get("maxRunning") ? Number(form.get("maxRunning")) : null,
    defaultHarness: form.get("defaultHarness") || null,
    defaultModel: form.get("defaultModel") || null,
    requireBugbot: form.get("requireBugbot") === "on",
  });

/** A raised cap frees slots, and a changed autonomy or Bugbot requirement changes the merge decision of the repo's open pull requests. */
async function kickAffected(repo: RepoFullName, requestId: string): Promise<void> {
  try {
    const { maxRunning } = await loadSettings(db().db);
    const jobs: JobId[] = [...(await jobsWaitingForSlot(db().db, maxRunning)), ...(await jobsAwaitingMerge(db().db, repo))];
    await kickJobs(await tasks(), jobs, { cause: "intent", id: requestId });
  } catch (error) {
    console.error(JSON.stringify({ level: "warn", component: "web", msg: "could not kick the jobs the repo policy affects", repo, error: String(error) }));
  }
}

export async function saveRepoPolicy(_previous: RepoPolicyState, form: FormData): Promise<RepoPolicyState> {
  const owner = await requireCan("change_settings");
  const ids = PolicyForm.safeParse({ repo: form.get("repo"), requestId: form.get("requestId") });
  if (!ids.success) return { kind: "error", message: "The policy form is incomplete. Reload the page." };
  const next = policyOf(form);
  if (!next.success) return { kind: "error", message: next.error.issues[0]?.message ?? "That policy is not valid." };
  const { repo, requestId } = ids.data;
  const result = await setRepoPolicy(db().db, { repo, next: next.data, by: owner.actor, requestId });
  if (result === "not_registered") return { kind: "error", message: `${repo} is not registered, so nothing changed.` };
  if (result === "unchanged") return { kind: "unchanged" };
  revalidatePath(REPOS_PATH);
  revalidatePath("/");
  await kickAffected(repo, requestId);
  return { kind: "saved" };
}

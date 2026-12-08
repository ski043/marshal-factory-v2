"use server";

import { RepoFullName, syncRepoKey } from "@factory/core";
import { addRepo, isRegisteredRepo, setRepoEnabled } from "@factory/db";
import { redirect } from "next/navigation";
import { z } from "zod";
import { requireCan } from "../../../principal";
import { db, tasks } from "../../../services";
import { reachableRepos, sameRepo } from "./reach";
import { REPOS_PATH, resultPath } from "./result";

/** The form names a repo; only GitHub's live answer says the App reaches it. Returns GitHub's spelling of the name. */
async function reached(repo: RepoFullName): Promise<RepoFullName> {
  const reach = await reachableRepos();
  if (reach.kind !== "listed") redirect(resultPath(reach.kind, repo));
  const found = reach.repos.find((candidate) => sameRepo(candidate.fullName, repo));
  if (!found) redirect(resultPath("not_reachable", repo));
  return found.fullName;
}

/** Starts the workflow task that reads the repo's recipe on main and records it; the dashboard records nothing itself. */
async function startRecipeRead(repo: RepoFullName, requestId: string): Promise<boolean> {
  try {
    await (await tasks()).start("syncRepo", [{ repo }], syncRepoKey(repo, { cause: "request", id: requestId }));
    return true;
  } catch (error) {
    console.error(JSON.stringify({ level: "warn", component: "web", msg: "syncRepo did not start", repo, error: String(error) }));
    return false;
  }
}

const RepoForm = z.object({ repo: RepoFullName, requestId: z.uuid() });

export async function addRepository(form: FormData): Promise<void> {
  await requireCan("change_settings");
  const parsed = RepoForm.safeParse({ repo: form.get("repo"), requestId: form.get("requestId") });
  if (!parsed.success) redirect(REPOS_PATH);
  const name = await reached(parsed.data.repo);
  await addRepo(db().db, name);
  // A read that does not start now is started by reconcile, which reads every enabled repo never read.
  await startRecipeRead(name, parsed.data.requestId);
  redirect(resultPath("added", name));
}

export async function refreshRecipe(form: FormData): Promise<void> {
  await requireCan("change_settings");
  const parsed = RepoForm.safeParse({ repo: form.get("repo"), requestId: form.get("requestId") });
  if (!parsed.success) redirect(REPOS_PATH);
  const { repo, requestId } = parsed.data;
  if (!(await isRegisteredRepo(db().db, repo))) redirect(resultPath("not_registered", repo));
  redirect(resultPath((await startRecipeRead(repo, requestId)) ? "recipe_reading" : "recipe_not_started", repo));
}

export async function setRepositoryEnabled(form: FormData): Promise<void> {
  await requireCan("change_settings");
  const repo = RepoFullName.safeParse(form.get("repo"));
  const enabled = form.get("enabled");
  if (!repo.success || (enabled !== "true" && enabled !== "false")) redirect(REPOS_PATH);
  if (enabled === "true") await reached(repo.data);
  const changed = await setRepoEnabled(db().db, repo.data, enabled === "true");
  redirect(resultPath(changed ? (enabled === "true" ? "enabled" : "disabled") : "not_registered", repo.data));
}

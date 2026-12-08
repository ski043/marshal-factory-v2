"use server";

import { actorOf, RepoFullName, SecretName, SecretValue, syncRepoKey, warmRebuildKey } from "@factory/core";
import { addRepo, deleteRepoSecret, isRegisteredRepo, loadRepoRecipe, loadWarmTarget, saveRepoSecret, setRepoEnabled } from "@factory/db";
import { redirect } from "next/navigation";
import { z } from "zod";
import { requireCan } from "../../../principal";
import { db, sealingKey, tasks } from "../../../services";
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
  const owner = await requireCan("change_settings");
  const parsed = RepoForm.safeParse({ repo: form.get("repo"), requestId: form.get("requestId") });
  if (!parsed.success) redirect(REPOS_PATH);
  const name = await reached(parsed.data.repo);
  await addRepo(db().db, { repo: name, by: actorOf(owner.id), requestId: parsed.data.requestId });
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

/** Starts a build of the repo's warm snapshot from its last recipe read, even over a ready one or past three failures. */
export async function rebuildWarmSnapshot(form: FormData): Promise<void> {
  await requireCan("change_settings");
  const parsed = RepoForm.safeParse({ repo: form.get("repo"), requestId: form.get("requestId") });
  if (!parsed.success) redirect(REPOS_PATH);
  const { repo, requestId } = parsed.data;
  if (!(await isRegisteredRepo(db().db, repo))) redirect(resultPath("not_registered", repo));
  if (!(await loadWarmTarget(db().db, repo))) redirect(resultPath("warm_no_recipe", repo));
  try {
    await (await tasks()).start("buildWarmSnapshot", [{ repo, rebuild: true }], warmRebuildKey(requestId));
  } catch (error) {
    console.error(JSON.stringify({ level: "warn", component: "web", msg: "buildWarmSnapshot did not start", repo, error: String(error) }));
    redirect(resultPath("warm_not_started", repo));
  }
  redirect(resultPath("warm_rebuilding", repo));
}

/**
 * Seals the value before anything else sees it, and answers with a redirect that names the secret but never holds its
 * value. A recipe that lists env names takes only those, since setup passes on no other.
 */
export async function saveSecret(form: FormData): Promise<void> {
  const owner = await requireCan("change_settings");
  const repo = RepoFullName.safeParse(form.get("repo"));
  const requestId = z.uuid().safeParse(form.get("requestId"));
  if (!repo.success || !requestId.success) redirect(REPOS_PATH);
  const name = SecretName.safeParse(form.get("name"));
  if (!name.success) redirect(resultPath("secret_bad_name", repo.data));
  const value = SecretValue.safeParse(form.get("value"));
  if (!value.success) redirect(resultPath("secret_bad_value", repo.data, name.data));
  if (!(await isRegisteredRepo(db().db, repo.data))) redirect(resultPath("not_registered", repo.data));
  const listed = (await loadRepoRecipe(db().db, repo.data))?.recipe?.recipe.env ?? [];
  if (listed.length > 0 && !listed.some((env) => env.name === name.data)) redirect(resultPath("secret_not_in_recipe", repo.data, name.data));
  await saveRepoSecret(db().db, sealingKey(), { repo: repo.data, name: name.data, value: value.data, by: actorOf(owner.id), requestId: requestId.data });
  redirect(resultPath("secret_saved", repo.data, name.data));
}

export async function deleteSecret(form: FormData): Promise<void> {
  const owner = await requireCan("change_settings");
  const repo = RepoFullName.safeParse(form.get("repo"));
  const name = SecretName.safeParse(form.get("name"));
  const requestId = z.uuid().safeParse(form.get("requestId"));
  if (!repo.success || !name.success || !requestId.success) redirect(REPOS_PATH);
  const result = await deleteRepoSecret(db().db, { repo: repo.data, name: name.data, by: actorOf(owner.id), requestId: requestId.data });
  redirect(resultPath(result === "not_found" ? "secret_not_found" : "secret_deleted", repo.data, name.data));
}

export async function setRepositoryEnabled(form: FormData): Promise<void> {
  const owner = await requireCan("change_settings");
  const parsed = RepoForm.safeParse({ repo: form.get("repo"), requestId: form.get("requestId") });
  const enabled = form.get("enabled");
  if (!parsed.success || (enabled !== "true" && enabled !== "false")) redirect(REPOS_PATH);
  const { repo, requestId } = parsed.data;
  if (enabled === "true") await reached(repo);
  const result = await setRepoEnabled(db().db, { repo, by: actorOf(owner.id), requestId }, enabled === "true");
  redirect(resultPath(result === "not_registered" ? "not_registered" : enabled === "true" ? "enabled" : "disabled", repo));
}

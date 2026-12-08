"use server";

import { RepoFullName } from "@factory/core";
import { addRepo, setRepoEnabled } from "@factory/db";
import { redirect } from "next/navigation";
import { requireCan } from "../../../principal";
import { db } from "../../../services";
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

export async function addRepository(form: FormData): Promise<void> {
  await requireCan("change_settings");
  const repo = RepoFullName.safeParse(form.get("repo"));
  if (!repo.success) redirect(REPOS_PATH);
  const name = await reached(repo.data);
  await addRepo(db().db, name);
  redirect(resultPath("added", name));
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

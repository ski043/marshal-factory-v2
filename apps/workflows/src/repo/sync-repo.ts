import { FACTORY_ACTOR, type JobId, onboardingDraft, type Recipe, RECIPE_PATH, type RecipeRead, recipeRead, RepoFullName, truncatedWarmFiles, warmFileLines } from "@factory/core";
import { BASE_BRANCH, type Db, isRegisteredRepo, lastMergedOnboarding, loadRepoRecipe, loadWarmTarget, recordRecipeRead, warmFilesDigest } from "@factory/db";
import type { PrReader } from "@factory/github";
import { intake } from "@factory/sources";
import { z } from "zod";
import { Refused } from "../failure";
import { ensureWarmBuild, type WarmStart, type WarmStartDeps } from "../warm/build-warm-snapshot";

export const SyncRepoInput = z.strictObject({ repo: RepoFullName });
export type SyncRepoInput = z.infer<typeof SyncRepoInput>;

export interface SyncRepoDeps extends WarmStartDeps {
  db: Db;
  prReader: () => Promise<PrReader | null>;
  clock: () => Date;
  maxRunning: number;
}

export type SyncRepoResult = { read: RecipeRead["kind"]; mainSha: string; recorded: boolean; warm: WarmStart | null; onboarding: JobId | null };

/**
 * Reads RECIPE_PATH and the warm key's files at the sha main points at now, records what it found, and starts a warm
 * snapshot build when main's warm key has none, or the onboarding job that writes the recipe when main has none. It reads
 * main, not the sha a push named, so runs that finish out of order still settle on the newest main.
 */
export async function syncRepo(deps: SyncRepoDeps, { repo }: SyncRepoInput): Promise<SyncRepoResult> {
  if (!(await isRegisteredRepo(deps.db, repo))) throw new Refused(`${repo} is not registered`);
  const reader = await deps.prReader();
  if (!reader) throw new Refused("no GitHub App is set up");
  const resolvedAt = deps.clock();
  const mainSha = await reader.branchHead(repo, BASE_BRANCH);
  const read = recipeRead(await reader.readFile(repo, RECIPE_PATH, mainSha));
  const kept = await keptRecipe(deps.db, repo, read);
  const warmFiles = kept ? await warmFilesAt(reader, repo, mainSha, kept) : null;
  const { recorded } = await recordRecipeRead(deps.db, repo, mainSha, read, resolvedAt, warmFiles);
  const target = recorded ? await loadWarmTarget(deps.db, repo) : null;
  const warm = target ? await ensureWarmBuild(deps, target, resolvedAt) : null;
  const onboarding = recorded && read.kind === "none" ? await startOnboarding(deps, repo, resolvedAt) : null;
  return { read: read.kind, mainSha, recorded, warm, onboarding };
}

/** Claims the current generation's job, so every read of a recipe-less main converges on one job; a disabled repo gets none. */
async function startOnboarding(deps: SyncRepoDeps, repo: RepoFullName, readAt: Date): Promise<JobId | null> {
  const draft = onboardingDraft(repo, await lastMergedOnboarding(deps.db, repo), readAt);
  if (!draft) return null;
  const result = await intake({ db: deps.db, tasks: async () => deps.tasks, maxRunning: deps.maxRunning }, { source: "onboarding", ...draft, repo, by: FACTORY_ACTOR });
  return result.kind === "claimed" ? result.claimed.job : null;
}

/** The recipe the row keeps after this read: the new one, the last good one past an invalid file, or none. */
async function keptRecipe(db: Db, repo: RepoFullName, read: RecipeRead): Promise<Recipe | null> {
  if (read.kind === "ok") return read.recipe;
  if (read.kind === "none") return null;
  return (await loadRepoRecipe(db, repo))?.recipe?.recipe ?? null;
}

async function warmFilesAt(reader: PrReader, repo: RepoFullName, mainSha: string, recipe: Recipe): Promise<string> {
  const tree = await reader.treeFiles(repo, mainSha);
  return tree.truncated ? truncatedWarmFiles(mainSha) : warmFilesDigest(warmFileLines(recipe, tree.files));
}

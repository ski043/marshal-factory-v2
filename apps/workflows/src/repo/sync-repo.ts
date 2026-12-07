import { RECIPE_PATH, type RecipeRead, recipeRead, RepoFullName } from "@factory/core";
import { BASE_BRANCH, type Db, isRegisteredRepo, recordRecipeRead } from "@factory/db";
import type { PrReader } from "@factory/github";
import { z } from "zod";
import { Refused } from "../failure";

export const SyncRepoInput = z.strictObject({ repo: RepoFullName });
export type SyncRepoInput = z.infer<typeof SyncRepoInput>;

export interface SyncRepoDeps {
  db: Db;
  prReader: () => Promise<PrReader | null>;
  clock: () => Date;
}

export type SyncRepoResult = { read: RecipeRead["kind"]; mainSha: string; recorded: boolean };

/**
 * Reads RECIPE_PATH at the sha main points at now and records what it found. It reads main, not the sha a push named, so runs
 * that finish out of order still settle on the newest main.
 */
export async function syncRepo(deps: SyncRepoDeps, { repo }: SyncRepoInput): Promise<SyncRepoResult> {
  if (!(await isRegisteredRepo(deps.db, repo))) throw new Refused(`${repo} is not registered`);
  const reader = await deps.prReader();
  if (!reader) throw new Refused("no GitHub App is set up");
  const resolvedAt = deps.clock();
  const mainSha = await reader.branchHead(repo, BASE_BRANCH);
  const read = recipeRead(await reader.readFile(repo, RECIPE_PATH, mainSha));
  const { recorded } = await recordRecipeRead(deps.db, repo, mainSha, read, resolvedAt);
  return { read: read.kind, mainSha, recorded };
}

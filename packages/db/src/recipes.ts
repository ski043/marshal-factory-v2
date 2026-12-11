import { canonicalRecipe, type Recipe, RecipeHash, type RecipeRead, type RepoFullName } from "@factory/core";
import { and, asc, eq, isNotNull, isNull, or, sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import type { Db, Queryable, Tx } from "./pool";
import { recipes, repoRecipes, repos } from "./schema";

export const recipeHashOf = (recipe: Recipe): RecipeHash => RecipeHash.parse(createHash("sha256").update(canonicalRecipe(recipe)).digest("hex"));

/** The latest read of a repo's recipe on main. `recipe` is the last good one, which an invalid read keeps. */
export interface RepoRecipe {
  repo: RepoFullName;
  mainSha: string;
  readAt: Date;
  error: string | null;
  recipe: { hash: RecipeHash; recipe: Recipe } | null;
}

/**
 * Records what a read of main at `mainSha` found. `readAt` is when main was resolved: a read that resolved main earlier
 * than the recorded one changes nothing, so concurrent reads settle on the newest main and a retry lands on the same row.
 * `warmFiles` is the warm key's file digest under the recipe the row keeps (`warmFilesDigest`), or null when it keeps none.
 */
export async function recordRecipeRead(db: Db, repo: RepoFullName, mainSha: string, read: RecipeRead, readAt: Date, warmFiles: string | null): Promise<{ recorded: boolean }> {
  return db.transaction(async (tx) => {
    const hash = read.kind === "ok" ? recipeHashOf(read.recipe) : null;
    if (hash && read.kind === "ok") await tx.insert(recipes).values({ hash, recipe: read.recipe }).onConflictDoNothing();
    const error = read.kind === "invalid" ? read.error : null;
    const written = await tx
      .insert(repoRecipes)
      .values({ repo, recipeHash: hash, mainSha, error, readAt, warmFiles })
      .onConflictDoUpdate({
        target: repoRecipes.repo,
        set: { recipeHash: read.kind === "invalid" ? sql`${repoRecipes.recipeHash}` : sql`excluded.recipe_hash`, mainSha, error, readAt, warmFiles },
        setWhere: sql`${repoRecipes.readAt} <= excluded.read_at`,
      })
      .returning({ repo: repoRecipes.repo });
    return { recorded: written.length > 0 };
  });
}

/** True while the read of main at `readAt` is the newest recorded one and found no recipe file. It locks the row, so a newer read waits for the caller's transaction. */
export async function noRecipeReadHolds(tx: Tx, repo: RepoFullName, readAt: Date): Promise<boolean> {
  const [row] = await tx.select({ readAt: repoRecipes.readAt, hash: repoRecipes.recipeHash, error: repoRecipes.error }).from(repoRecipes).where(eq(repoRecipes.repo, repo)).for("update");
  return row !== undefined && row.readAt.getTime() === readAt.getTime() && row.hash === null && row.error === null;
}

const RECIPE_COLUMNS = { repo: repoRecipes.repo, mainSha: repoRecipes.mainSha, readAt: repoRecipes.readAt, error: repoRecipes.error, hash: recipes.hash, recipe: recipes.recipe };

type Row = { repo: RepoFullName; mainSha: string; readAt: Date; error: string | null; hash: RecipeHash | null; recipe: Recipe | null };
const repoRecipeOf = ({ hash, recipe, ...read }: Row): RepoRecipe => ({ ...read, recipe: hash && recipe ? { hash, recipe } : null });

/** Null when the repo's recipe was never read. */
export async function loadRepoRecipe(db: Queryable, repo: RepoFullName): Promise<RepoRecipe | null> {
  const [row] = await db.select(RECIPE_COLUMNS).from(repoRecipes).leftJoin(recipes, eq(recipes.hash, repoRecipes.recipeHash)).where(eq(repoRecipes.repo, repo));
  return row ? repoRecipeOf(row) : null;
}

/** The recipe an attempt pinned. Rows in `recipes` are never removed, so a pinned hash always has one. */
export async function loadPinnedRecipe(db: Queryable, hash: RecipeHash): Promise<Recipe> {
  const [row] = await db.select({ recipe: recipes.recipe }).from(recipes).where(eq(recipes.hash, hash));
  if (!row) throw new Error(`recipe ${hash} is pinned but not stored`);
  return row.recipe;
}

export async function listRepoRecipes(db: Queryable): Promise<RepoRecipe[]> {
  const rows = await db.select(RECIPE_COLUMNS).from(repoRecipes).leftJoin(recipes, eq(recipes.hash, repoRecipes.recipeHash)).orderBy(asc(repoRecipes.repo));
  return rows.map(repoRecipeOf);
}

/** Registered, enabled repos whose recipe was never read, or was read before reads recorded its warm files. */
export async function unreadRecipeRepos(db: Queryable): Promise<RepoFullName[]> {
  const rows = await db
    .select({ repo: repos.fullName })
    .from(repos)
    .leftJoin(repoRecipes, eq(repoRecipes.repo, repos.fullName))
    .where(and(eq(repos.enabled, true), or(isNull(repoRecipes.repo), and(isNotNull(repoRecipes.recipeHash), isNull(repoRecipes.warmFiles)))))
    .orderBy(asc(repos.fullName));
  return rows.map((row) => row.repo);
}

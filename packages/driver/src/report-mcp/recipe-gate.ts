import { parseRecipe, RECIPE_PATH } from "@factory/core";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const readOrNull = (read: () => string) => {
  try {
    return read();
  } catch {
    return null;
  }
};

/**
 * Why request_pr should refuse this checkout, or null: the agent changed RECIPE_PATH into something that is not a recipe.
 * A broken recipe the agent left as main has it does not block unrelated work. The factory checks the change set again
 * before it pushes; this only lets the agent fix the file in the same turn.
 */
export function checkoutRecipeIssue(checkout: string | undefined): string | null {
  if (!checkout) return null;
  const text = readOrNull(() => readFileSync(join(checkout, RECIPE_PATH), "utf8"));
  if (text === null) return null;
  const parsed = parseRecipe(text);
  if (parsed.ok) return null;
  const onMain = readOrNull(() => execFileSync("git", ["show", `origin/main:${RECIPE_PATH}`], { cwd: checkout, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
  if (onMain === text) return null;
  return `request_pr refused: ${parsed.error} Fix ${RECIPE_PATH}, then call request_pr again.`;
}

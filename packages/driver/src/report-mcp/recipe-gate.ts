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

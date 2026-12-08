import { RepoFullName, SecretName } from "@factory/core";

export const REPOS_PATH = "/repos";

const RESULTS = {
  added: (repo: string) => `${repo} added. New jobs can use it. Its recipe is read from main in the background.`,
  recipe_reading: (repo: string) => `Reading the recipe on ${repo}'s main. Reload in a few seconds to see it.`,
  recipe_not_started: (repo: string) => `The recipe read for ${repo} did not start. Try again in a minute.`,
  warm_rebuilding: (repo: string) => `Rebuilding ${repo}'s warm snapshot. Jobs keep starting from the current one, or the base, until it is ready.`,
  warm_not_started: (repo: string) => `The warm snapshot build for ${repo} did not start. Try again in a minute.`,
  warm_no_recipe: (repo: string) => `${repo} has no recipe read from main, so there is no warm snapshot to build. Refresh recipe first.`,
  enabled: (repo: string) => `${repo} enabled.`,
  disabled: (repo: string) => `${repo} disabled. The New job form no longer offers it; jobs already running carry on.`,
  not_registered: (repo: string) => `${repo} is not registered, so nothing changed.`,
  not_reachable: (repo: string) => `The GitHub App cannot reach ${repo}, so nothing changed. Install the App on it first.`,
  no_app: (repo: string) => `No GitHub App is stored, so ${repo} was not changed.`,
  unreachable: (repo: string) => `GitHub did not answer, so ${repo} was not changed. Try again in a minute.`,
  secret_saved: (repo: string, name: string) => `${name} saved for ${repo}. Jobs that start from now on get it; its value is not shown again.`,
  secret_deleted: (repo: string, name: string) => `${name} deleted from ${repo}.`,
  secret_not_found: (repo: string, name: string) => `${repo} has no secret ${name}, so nothing changed.`,
  secret_not_in_recipe: (repo: string, name: string) => `${repo}'s recipe does not list ${name}, so setup would never get it. Nothing was saved.`,
  secret_bad_name: (repo: string) => `A secret's name takes letters, digits and underscores, and does not start with a digit. Nothing was saved for ${repo}.`,
  secret_bad_value: (repo: string) => `A secret's value must be one line of at most 16 384 characters. Nothing was saved for ${repo}.`,
} as const satisfies Record<string, (repo: string, name: string) => string>;
export type RepoResult = keyof typeof RESULTS;

/** Names a secret by its name only: its value never reaches a URL. */
export const resultPath = (result: RepoResult, repo: RepoFullName, secret?: string) =>
  `${REPOS_PATH}?result=${result}&repo=${encodeURIComponent(repo)}${secret ? `&name=${encodeURIComponent(secret)}` : ""}`;

export function noticeOf(result: unknown, repo: unknown, secret?: unknown): string | null {
  const name = RepoFullName.safeParse(repo);
  if (typeof result !== "string" || !Object.hasOwn(RESULTS, result) || !name.success) return null;
  const secretName = SecretName.safeParse(secret);
  return RESULTS[result as RepoResult](name.data, secretName.success ? secretName.data : "the secret");
}

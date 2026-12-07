import { RepoFullName } from "@factory/core";

export const REPOS_PATH = "/repos";

const RESULTS = {
  added: (repo: string) => `${repo} added. New jobs can use it. Its recipe is read from main in the background.`,
  recipe_reading: (repo: string) => `Reading the recipe on ${repo}'s main. Reload in a few seconds to see it.`,
  recipe_not_started: (repo: string) => `The recipe read for ${repo} did not start. Try again in a minute.`,
  enabled: (repo: string) => `${repo} enabled.`,
  disabled: (repo: string) => `${repo} disabled. The New job form no longer offers it; jobs already running carry on.`,
  not_registered: (repo: string) => `${repo} is not registered, so nothing changed.`,
  not_reachable: (repo: string) => `The GitHub App cannot reach ${repo}, so nothing changed. Install the App on it first.`,
  no_app: (repo: string) => `No GitHub App is stored, so ${repo} was not changed.`,
  unreachable: (repo: string) => `GitHub did not answer, so ${repo} was not changed. Try again in a minute.`,
} as const satisfies Record<string, (repo: string) => string>;
export type RepoResult = keyof typeof RESULTS;

export const resultPath = (result: RepoResult, repo: RepoFullName) => `${REPOS_PATH}?result=${result}&repo=${encodeURIComponent(repo)}`;

export function noticeOf(result: unknown, repo: unknown): string | null {
  const name = RepoFullName.safeParse(repo);
  if (typeof result !== "string" || !Object.hasOwn(RESULTS, result) || !name.success) return null;
  return RESULTS[result as RepoResult](name.data);
}

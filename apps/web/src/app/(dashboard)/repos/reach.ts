import type { RepoFullName } from "@factory/core";
import type { ReachableRepo } from "@factory/github";
import { storedApp } from "../../../github/app";

export type Reach = { kind: "no_app" } | { kind: "unreachable"; error: string } | { kind: "listed"; repos: ReachableRepo[] };

export async function reachableRepos(): Promise<Reach> {
  try {
    const app = await storedApp();
    if (!app) return { kind: "no_app" };
    return { kind: "listed", repos: await app.installationRepos() };
  } catch (error) {
    return { kind: "unreachable", error: error instanceof Error ? error.message : String(error) };
  }
}

/** GitHub matches repo names without case. */
export const sameRepo = (a: RepoFullName, b: RepoFullName) => a.toLowerCase() === b.toLowerCase();

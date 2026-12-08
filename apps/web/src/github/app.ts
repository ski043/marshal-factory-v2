import { gitHubAppCredentials } from "@factory/db";
import { gitHubApp, type GitHubApp, gitHubFetch } from "@factory/github";
import { db, sealingKey } from "../services";

/** The stored GitHub App as the dashboard calls it, or null when none is stored. */
export async function storedApp(): Promise<GitHubApp | null> {
  const credentials = await gitHubAppCredentials(db().db, sealingKey());
  return credentials ? gitHubApp(credentials, { fetch: gitHubFetch(process.env) }) : null;
}

import { type GitHubAppInfo, gitHubAppCredentials, storedGitHubApp } from "@factory/db";
import { appManifest, gitHubApp, type Installations, installUrl, MANIFEST_FORM_URL } from "@factory/github";
import { randomBytes } from "node:crypto";
import { authConfig } from "../../../auth";
import { issueStateNonce, manifestState } from "../../../github-app";
import { requireOwner } from "../../../owner";
import { db, sealingKey } from "../../../services";

export const dynamic = "force-dynamic";

const RESULTS: Record<string, string> = {
  saved: "The GitHub App was created and saved.",
  already_stored: "This factory already has a GitHub App, shown below.",
  bad_state: "The callback did not come from this session's Create button, or that button was already used, so nothing was saved. Start again from this page.",
  missing_code: "GitHub sent no code back, so nothing was saved. Start again from this page.",
  code_rejected: "GitHub rejected the code. It is single-use and expires after an hour. Start again from this page.",
  wrong_owner: "The App GitHub created belongs to another account than the signed-in owner, so nothing was saved. Delete that App on GitHub and start again from this page.",
};

export default async function GitHubAppSetup({ searchParams }: { searchParams: Promise<{ result?: string | string[] }> }) {
  const owner = await requireOwner();
  const { result } = await searchParams;
  const notice = typeof result === "string" ? RESULTS[result] : undefined;
  const app = await storedGitHubApp(db().db);
  return (
    <main>
      <h1>GitHub App</h1>
      {notice && <p role="status">{notice}</p>}
      {app ? <StoredApp app={app} installations={await installationsOf()} /> : <CreateApp state={await newManifestState(owner.sessionId)} />}
    </main>
  );
}

async function newManifestState(sessionId: string): Promise<string> {
  const now = Date.now();
  return manifestState(authConfig(process.env).secret, sessionId, now, await issueStateNonce(db().db, now));
}

function CreateApp({ state }: { state: string }) {
  const manifest = appManifest(authConfig(process.env).baseURL, randomBytes(3).toString("hex"));
  return (
    <form method="post" action={`${MANIFEST_FORM_URL}?state=${encodeURIComponent(state)}`}>
      <p>
        The factory pushes branches and opens PRs as its own GitHub App. GitHub creates it under your account with read and write access to contents and
        pull requests, and read access to checks. Nothing is installed until you pick repositories in the next step.
      </p>
      <input type="hidden" name="manifest" value={JSON.stringify(manifest)} />
      <button type="submit">Create GitHub App</button>
    </form>
  );
}

type InstallationCheck = { kind: "listed"; installations: Installations } | { kind: "unreachable"; error: string };

async function installationsOf(): Promise<InstallationCheck> {
  try {
    const credentials = await gitHubAppCredentials(db().db, sealingKey());
    if (!credentials) return { kind: "unreachable", error: "the App's credentials are missing" };
    return { kind: "listed", installations: await gitHubApp(credentials).installations() };
  } catch (error) {
    return { kind: "unreachable", error: error instanceof Error ? error.message : String(error) };
  }
}

function StoredApp({ app, installations }: { app: GitHubAppInfo; installations: InstallationCheck }) {
  return (
    <section>
      <p>
        <a href={app.htmlUrl}>{app.slug}</a> (App id {app.appId}), created by {app.ownerLogin}.
      </p>
      {installations.kind === "unreachable" && <p>Could not ask GitHub where the App is installed: {installations.error}</p>}
      {installations.kind === "listed" && installations.installations.length === 0 && <p>Not installed on any account yet.</p>}
      {installations.kind === "listed" && installations.installations.length > 0 && (
        <p>Installed on {installations.installations.map((installation) => installation.account?.login ?? `installation ${installation.id}`).join(", ")}.</p>
      )}
      <a href={installUrl(app.slug)}>Install on repositories</a>
    </section>
  );
}

import { type GitHubAppInfo, gitHubAppCredentials, recentDeliveries, storedGitHubApp, webhookSecret } from "@factory/db";
import { PERMISSION_LABELS } from "@factory/core";
import { type AppConfig, appManifest, gitHubApp, type Installations, installUrl, MANIFEST_FORM_URL, missingPermissions, REQUIRED_APP_CONFIG } from "@factory/github";
import { randomBytes } from "node:crypto";
import { authConfig } from "../../../auth";
import { issueStateNonce, manifestState } from "../../../github-app";
import { requireCan } from "../../../principal";
import { db, sealingKey } from "../../../services";
import { WebhookSection } from "./webhook-section";
import { type HookState, readHookState } from "../../../github/hook-state";

export const dynamic = "force-dynamic";

const RESULTS: Record<string, string> = {
  saved: "The GitHub App was created and saved.",
  already_stored: "This factory already has a GitHub App, shown below.",
  bad_state: "The callback did not come from this session's Create button, or that button was already used, so nothing was saved. Start again from this page.",
  missing_code: "GitHub sent no code back, so nothing was saved. Start again from this page.",
  code_rejected: "GitHub rejected the code. It is single-use and expires after an hour. Start again from this page.",
  wrong_owner: "The App GitHub created belongs to another account than the signed-in owner, so nothing was saved. Delete that App on GitHub and start again from this page.",
  webhook_started: "Configure webhook started. Reload in a few seconds: the secret shows as stored once GitHub accepted it.",
  webhook_not_started: "Configure webhook could not reach Render, so nothing changed. Try again in a minute.",
};

export default async function GitHubAppSetup({ searchParams }: { searchParams: Promise<{ result?: string | string[] }> }) {
  const owner = await requireCan("change_settings");
  const { result } = await searchParams;
  const notice = typeof result === "string" ? RESULTS[result] : undefined;
  const app = await storedGitHubApp(db().db);
  return (
    <main className="mx-auto flex w-full max-w-3xl flex-col gap-4 px-4 py-8 text-sm [&_a]:underline [&_a]:underline-offset-4">
      <h1 className="text-xl font-semibold">GitHub App</h1>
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
        pull requests, and read access to checks, commit statuses and Actions. Nothing is installed until you pick repositories in the next step.
      </p>
      <input type="hidden" name="manifest" value={JSON.stringify(manifest)} />
      <button type="submit">Create GitHub App</button>
    </form>
  );
}

type InstallationCheck = { kind: "listed"; app: AppConfig; installations: Installations; hook: HookState } | { kind: "unreachable"; error: string };

async function installationsOf(): Promise<InstallationCheck> {
  try {
    const credentials = await gitHubAppCredentials(db().db, sealingKey());
    if (!credentials) return { kind: "unreachable", error: "the App's credentials are missing" };
    const app = gitHubApp(credentials);
    const [config, installations, hook] = await Promise.all([app.config(), app.installations(), readHookState(app, origin())]);
    return { kind: "listed", app: config, installations, hook };
  } catch (error) {
    return { kind: "unreachable", error: error instanceof Error ? error.message : String(error) };
  }
}

const origin = () => new URL(authConfig(process.env).baseURL).origin;

async function StoredApp({ app, installations }: { app: GitHubAppInfo; installations: InstallationCheck }) {
  const webhook = {
    origin: origin(),
    slug: app.slug,
    secretStored: (await webhookSecret(db().db, sealingKey())) !== null,
    events: installations.kind === "listed" ? installations.app.events : null,
    hook: installations.kind === "listed" ? installations.hook : ({ kind: "unknown", error: installations.error } as const),
    deliveries: await recentDeliveries(db().db, 10),
  };
  return (
    <section className="flex flex-col gap-4">
      <p>
        <a href={app.htmlUrl}>{app.slug}</a> (App id {app.appId}), created by {app.ownerLogin}.
      </p>
      {installations.kind === "unreachable" && <p>Could not ask GitHub where the App is installed: {installations.error}</p>}
      {installations.kind === "listed" && installations.installations.length === 0 && <p>Not installed on any account yet.</p>}
      {installations.kind === "listed" && installations.installations.length > 0 && (
        <p>Installed on {installations.installations.map((installation) => installation.account?.login ?? `installation ${installation.id}`).join(", ")}.</p>
      )}
      {installations.kind === "listed" && <Checklist app={installations.app} installations={installations.installations} slug={app.slug} />}
      <a href={installUrl(app.slug)}>Install on repositories</a>
      <WebhookSection {...webhook} />
    </section>
  );
}

const permissionName = (name: string) => `${PERMISSION_LABELS[name] ?? name} ${REQUIRED_APP_CONFIG.permissions[name as keyof typeof REQUIRED_APP_CONFIG.permissions]}`;

/** GitHub adds a permission to the App at once, but an installation holds it only after its owner approves the change. */
function Checklist({ app, installations, slug }: { app: AppConfig; installations: Installations; slug: string }) {
  const onApp = missingPermissions(app.permissions);
  const pending = installations.map((i) => ({ who: i.account?.login ?? `installation ${i.id}`, missing: missingPermissions(i.permissions) })).filter((i) => i.missing.length > 0);
  const complete = onApp.length === 0 && pending.length === 0;
  return (
    <div data-checklist={complete ? "complete" : "missing"}>
      <h2 className="text-lg font-semibold">Permissions</h2>
      <ul>
        {Object.keys(REQUIRED_APP_CONFIG.permissions).map((name) => {
          const missing = onApp.includes(name as (typeof onApp)[number]) || pending.some((i) => i.missing.includes(name as (typeof onApp)[number]));
          return (
            <li key={name} data-permission={name} data-state={missing ? "missing" : "present"}>
              {missing ? "Missing" : "Present"}: {permissionName(name)}
            </li>
          );
        })}
      </ul>
      {onApp.length > 0 && (
        <p>
          The App lacks {onApp.map(permissionName).join(", ")}. Add {onApp.length === 1 ? "it" : "them"} under <a href={`https://github.com/settings/apps/${encodeURIComponent(slug)}/permissions`}>Permissions & events</a> on GitHub.
        </p>
      )}
      {pending.map((i) => (
        <p key={i.who}>
          The installation on {i.who} has not approved {i.missing.map(permissionName).join(", ")}. Its owner approves the change from GitHub's installation settings.
        </p>
      ))}
      {complete && <p>Every permission the factory needs is present on the App and on every installation.</p>}
    </div>
  );
}

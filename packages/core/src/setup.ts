import { SNAPSHOT_BUILD_MAX_FAILURES, type SnapshotBuildState } from "./snapshot-build";

export type BaseSnapshotPhase = "not_started" | "building" | "failed" | "exhausted" | "ready";

export function baseSnapshotPhase(state: SnapshotBuildState | null): BaseSnapshotPhase {
  if (!state) return "not_started";
  if (state.kind === "missing") return state.failures > 0 ? "failed" : "not_started";
  return state.kind;
}

export interface SetupFacts {
  passkey: boolean;
  gitHubApp: boolean;
  webhookSecret: boolean;
  providerConnected: boolean;
  serverKey: boolean;
  baseSnapshot: BaseSnapshotPhase;
  enabledRepo: boolean;
  anyJob: boolean;
  slack: "none" | "connecting" | "connected" | "failed";
}

export type SetupStepId = "sign_in" | "passkey" | "github_app" | "install_app" | "provider" | "base_snapshot" | "repo" | "first_job" | "slack";
export type SetupStepState = "done" | "todo";

export interface SetupStep {
  id: SetupStepId;
  title: string;
  state: SetupStepState;
  href?: string;
  detail?: string;
  optional?: true;
}

type Progress = { state: SetupStepState; detail?: string };

const doneWhen = (done: boolean, todo: string): Progress => (done ? { state: "done" } : { state: "todo", detail: todo });

const BASE_SNAPSHOT: Record<BaseSnapshotPhase, Progress> = {
  not_started: { state: "todo", detail: "Reconcile starts the first build within a minute of the deploy." },
  building: { state: "todo", detail: "Building. Jobs start once it is ready." },
  failed: { state: "todo", detail: `The last build failed. Reconcile retries within a minute, up to ${SNAPSHOT_BUILD_MAX_FAILURES} times in a row.` },
  exhausted: { state: "todo", detail: `${SNAPSHOT_BUILD_MAX_FAILURES} builds failed in a row. Read the error on the dashboard home and click Build again.` },
  ready: { state: "done" },
};

const SLACK: Record<SetupFacts["slack"], Progress> = {
  none: { state: "todo", detail: "Create the Slack app from the manifest and paste its credentials, to file jobs and answer questions from Slack." },
  connecting: { state: "todo", detail: "The factory is checking the bot token. Reload the Slack page in a few seconds." },
  failed: { state: "todo", detail: "Slack refused the credentials. The Slack page says why." },
  connected: { state: "done" },
};

const STEPS: readonly { id: SetupStepId; title: string; href?: string; optional?: true; progress: (facts: SetupFacts) => Progress }[] = [
  { id: "sign_in", title: "Sign in as the owner", progress: () => ({ state: "done" }) },
  { id: "passkey", title: "Add a passkey", href: "/account", progress: (facts) => doneWhen(facts.passkey, "Open your account and click Add passkey. It signs you in when GitHub is unavailable.") },
  { id: "github_app", title: "Create the GitHub App", href: "/setup/github-app", progress: (facts) => doneWhen(facts.gitHubApp, "Click Create GitHub App and confirm on GitHub.") },
  {
    id: "install_app",
    title: "Install the App and configure the webhook",
    href: "/setup/github-app",
    progress: (facts) =>
      facts.gitHubApp ? doneWhen(facts.webhookSecret, "Install the App on the repositories the factory may work on, then click Configure webhook.") : { state: "todo", detail: "Create the GitHub App first." },
  },
  {
    id: "provider",
    title: "Connect a provider",
    href: "/connect",
    progress: (facts) => doneWhen(facts.providerConnected || facts.serverKey, "Connect a provider with an API key or a subscription login, or set ANTHROPIC_API_KEY on factory-web."),
  },
  { id: "base_snapshot", title: "Wait for the base sandbox snapshot", href: "/", progress: (facts) => BASE_SNAPSHOT[facts.baseSnapshot] },
  { id: "repo", title: "Add a repository", href: "/repos", progress: (facts) => doneWhen(facts.enabledRepo, "Click Add next to a repository the GitHub App is installed on.") },
  { id: "first_job", title: "File the first job", href: "/", progress: (facts) => doneWhen(facts.anyJob, "File a job with the form on the dashboard home.") },
  { id: "slack", title: "Connect Slack", href: "/setup/slack", optional: true, progress: (facts) => SLACK[facts.slack] },
];

export function setupChecklist(facts: SetupFacts): SetupStep[] {
  return STEPS.map(({ progress, ...step }) => ({ ...step, ...progress(facts) }));
}

export const setupRemaining = (steps: readonly SetupStep[]): number => steps.filter((step) => step.state === "todo" && !step.optional).length;

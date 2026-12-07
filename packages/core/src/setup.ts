import { BASE_BUILD_MAX_FAILURES, type BaseBuildState } from "./base-build";

export type BaseSnapshotPhase = "not_started" | "building" | "failed" | "exhausted" | "ready";

export function baseSnapshotPhase(state: BaseBuildState | null): BaseSnapshotPhase {
  if (!state) return "not_started";
  if (state.kind === "missing") return state.failures > 0 ? "failed" : "not_started";
  return state.kind;
}

export type WebhookSetup = "no_secret" | "secret_stored" | "delivering";

export interface SetupFacts {
  gitHubApp: boolean;
  webhook: WebhookSetup;
  providerConnected: boolean;
  serverKey: boolean;
  baseSnapshot: BaseSnapshotPhase;
  enabledRepo: boolean;
  anyJob: boolean;
}

export type SetupStepId = "sign_in" | "passkey" | "github_app" | "install_app" | "provider" | "base_snapshot" | "repo" | "first_job";
export type SetupStepState = "done" | "todo" | "coming";

export interface SetupStep {
  id: SetupStepId;
  title: string;
  state: SetupStepState;
  href?: string;
  detail?: string;
}

type Progress = { state: SetupStepState; detail?: string };

const doneWhen = (done: boolean, todo: string): Progress => (done ? { state: "done" } : { state: "todo", detail: todo });

const WEBHOOK: Record<WebhookSetup, Progress> = {
  no_secret: { state: "todo", detail: "Install the App on the repositories the factory may work on, then click Configure webhook." },
  secret_stored: { state: "todo", detail: "The webhook secret is stored. Tick Active under Webhook in the App's settings on GitHub. The step is done when the first signed delivery arrives." },
  delivering: { state: "done" },
};

const BASE_SNAPSHOT: Record<BaseSnapshotPhase, Progress> = {
  not_started: { state: "todo", detail: "Reconcile starts the first build within a minute of the deploy." },
  building: { state: "todo", detail: "Building. Jobs start once it is ready." },
  failed: { state: "todo", detail: `The last build failed. Reconcile retries within a minute, up to ${BASE_BUILD_MAX_FAILURES} times in a row.` },
  exhausted: { state: "todo", detail: `${BASE_BUILD_MAX_FAILURES} builds failed in a row. Read the error on the dashboard home and click Build again.` },
  ready: { state: "done" },
};

const STEPS: readonly { id: SetupStepId; title: string; href?: string; progress: (facts: SetupFacts) => Progress }[] = [
  { id: "sign_in", title: "Sign in as the owner", progress: () => ({ state: "done" }) },
  { id: "passkey", title: "Add a passkey", progress: () => ({ state: "coming", detail: "Passkey sign-in is on its way. Until then, sign in with GitHub." }) },
  { id: "github_app", title: "Create the GitHub App", href: "/setup/github-app", progress: (facts) => doneWhen(facts.gitHubApp, "Click Create GitHub App and confirm on GitHub.") },
  {
    id: "install_app",
    title: "Install the App and configure the webhook",
    href: "/setup/github-app",
    progress: (facts) => (facts.gitHubApp ? WEBHOOK[facts.webhook] : { state: "todo", detail: "Create the GitHub App first." }),
  },
  {
    id: "provider",
    title: "Connect a provider",
    href: "/connect",
    progress: (facts) => doneWhen(facts.providerConnected || facts.serverKey, "Connect a provider with an API key or a subscription login, or set ANTHROPIC_API_KEY on factory-web."),
  },
  { id: "base_snapshot", title: "Wait for the base sandbox snapshot", href: "/", progress: (facts) => BASE_SNAPSHOT[facts.baseSnapshot] },
  { id: "repo", title: "Add a repository", progress: (facts) => doneWhen(facts.enabledRepo, "Set FACTORY_DEMO_REPO to owner/name on factory-web in Render. Render redeploys the service and registers the repository.") },
  { id: "first_job", title: "File the first job", href: "/", progress: (facts) => doneWhen(facts.anyJob, "File a job with the form on the dashboard home.") },
];

export function setupChecklist(facts: SetupFacts): SetupStep[] {
  return STEPS.map(({ progress, ...step }) => ({ ...step, ...progress(facts) }));
}

export const setupRemaining = (steps: readonly SetupStep[]): number => steps.filter((step) => step.state === "todo").length;

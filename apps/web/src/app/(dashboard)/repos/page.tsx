import { jobPath, missingEnv, type OnboardingJobView, onboardingStateOf, type Recipe, RECIPE_PATH, type RepoFullName, SECRET_MIN_LENGTH } from "@factory/core";
import { newestOnboardingJobs, listRepoRecipes, listRepos, listRepoSecrets, newestBaseSnapshotOverview, type RepoRecipe, type RepoRow, type RepoSecretInfo, type WarmSnapshotOverview, warmSnapshotOverviews } from "@factory/db";
import type { ReachableRepo } from "@factory/github";
import { PlugIcon } from "lucide-react";
import Link from "next/link";
import { randomUUID } from "node:crypto";
import type { ReactNode } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { LocalTime } from "@/components/local-time";
import { RepoPolicyForm } from "@/components/repos/repo-policy-form";
import { requireCan } from "../../../principal";
import { db } from "../../../services";
import { addRepository, deleteSecret, rebuildWarmSnapshot, refreshRecipe, saveSecret, setRepositoryEnabled } from "./actions";
import { type Reach, reachableRepos, sameRepo } from "./reach";
import { noticeOf } from "./result";

export const dynamic = "force-dynamic";

export default async function RepositoriesPage({ searchParams }: { searchParams: Promise<{ result?: string | string[]; repo?: string | string[]; name?: string | string[] }> }) {
  await requireCan("change_settings");
  const { result, repo, name } = await searchParams;
  const notice = noticeOf(result, repo, name);
  const warmOnCurrentBase = async () => warmSnapshotOverviews(db().db, (await newestBaseSnapshotOverview(db().db))?.newest ?? null);
  const [registered, recipes, secrets, warm, reach, onboarding] = await Promise.all([
    listRepos(db().db),
    listRepoRecipes(db().db),
    listRepoSecrets(db().db),
    warmOnCurrentBase(),
    reachableRepos(),
    newestOnboardingJobs(db().db),
  ]);
  return (
    <main className="mx-auto flex max-w-3xl flex-col gap-6 px-4 py-8">
      <header className="flex flex-col gap-1">
        <h1 className="text-xl font-semibold tracking-tight">Repositories</h1>
        <p className="text-sm text-muted-foreground">The repositories the factory works in. The New job form offers the enabled ones.</p>
      </header>
      {notice ? (
        <p role="status" className="rounded-lg border px-3 py-2 text-sm">
          {notice}
        </p>
      ) : null}
      <Registered repos={registered} recipes={recipes} secrets={secrets} warm={warm} reach={reach} onboarding={onboarding} />
      <Available repos={registered} reach={reach} />
    </main>
  );
}

function Registered({
  repos,
  recipes,
  secrets,
  warm,
  reach,
  onboarding,
}: {
  repos: RepoRow[];
  recipes: RepoRecipe[];
  secrets: RepoSecretInfo[];
  warm: WarmSnapshotOverview[];
  reach: Reach;
  onboarding: Map<RepoFullName, OnboardingJobView>;
}) {
  const lost = (repo: RepoRow) => reach.kind === "listed" && !reach.repos.some((r) => sameRepo(r.fullName, repo.fullName));
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2>Registered</h2>
        </CardTitle>
        <CardDescription>A disabled repository stays registered with its settings, and jobs already running in it carry on.</CardDescription>
      </CardHeader>
      <CardContent>
        {repos.length === 0 ? (
          <p className="text-sm text-muted-foreground">No repository is registered yet. Add one from the list below.</p>
        ) : (
          <ul aria-label="Registered repositories" className="flex flex-col divide-y">
            {repos.map((repo) => (
              <li key={repo.fullName} aria-label={repo.fullName} className="flex flex-col gap-1 py-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-sm">{repo.fullName}</span>
                    {repo.enabled ? <Badge>Enabled</Badge> : <Badge variant="outline">Disabled</Badge>}
                    {lost(repo) ? <Badge variant="destructive">GitHub App has no access</Badge> : null}
                  </div>
                  <div className="flex items-center gap-2">
                    <form action={refreshRecipe}>
                      <input type="hidden" name="repo" value={repo.fullName} />
                      <input type="hidden" name="requestId" value={randomUUID()} />
                      <Button type="submit" variant="ghost" size="sm" aria-label={`Refresh recipe of ${repo.fullName}`}>
                        Refresh recipe
                      </Button>
                    </form>
                    <form action={setRepositoryEnabled}>
                      <input type="hidden" name="repo" value={repo.fullName} />
                      <input type="hidden" name="enabled" value={String(!repo.enabled)} />
                      <input type="hidden" name="requestId" value={randomUUID()} />
                      <Button type="submit" variant="outline" size="sm" aria-label={`${repo.enabled ? "Disable" : "Enable"} ${repo.fullName}`}>
                        {repo.enabled ? "Disable" : "Enable"}
                      </Button>
                    </form>
                  </div>
                </div>
                <Onboarding repo={repo.fullName} read={recipes.find((r) => r.repo === repo.fullName) ?? null} job={onboarding.get(repo.fullName) ?? null} />
                <WarmState repo={repo.fullName} hasRecipe={Boolean(recipes.find((r) => r.repo === repo.fullName)?.recipe)} overview={warm.find((w) => w.repo === repo.fullName) ?? null} />
                <RepoPolicyForm repo={repo.fullName} policy={repo.policy} />
                <Secrets
                  repo={repo.fullName}
                  recipe={recipes.find((r) => r.repo === repo.fullName)?.recipe?.recipe ?? null}
                  saved={secrets.filter((s) => s.repo === repo.fullName)}
                />
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

/**
 * Names, purposes and times only: the page never holds a value, so none can reach the HTML. A value is typed into a
 * password field and posted once.
 */
function Secrets({ repo, recipe, saved }: { repo: RepoFullName; recipe: Recipe | null; saved: RepoSecretInfo[] }) {
  const listed = recipe?.env ?? [];
  const savedOf = (name: string) => saved.find((s) => s.name === name) ?? null;
  const unlisted = saved.filter((s) => !listed.some((env) => env.name === s.name));
  const missing = missingEnv(recipe ?? undefined, saved.map((s) => s.name));
  return (
    <section aria-label={`Secrets of ${repo}`} className="mt-2 flex flex-col gap-2 rounded-lg border p-3">
      <h3 className="text-sm font-medium">Secrets</h3>
      <p className="text-xs text-muted-foreground">
        {listed.length > 0
          ? "Setup commands get the secrets the recipe lists as environment variables."
          : recipe ? "The recipe lists no env names, so setup commands get every secret saved here as an environment variable." : "There is no recipe yet, so no setup runs and jobs use none of these. Once a recipe that lists no env names is read, its setup commands get every secret saved here."}{" "}
        Values are encrypted and never shown again. The agent never gets them, and setup logs show values of {SECRET_MIN_LENGTH} or more characters as [redacted].
      </p>
      {missing.length > 0 ? (
        <p className="text-xs text-destructive">
          Missing required: {missing.join(", ")}. Jobs in this repository fail setup until each is saved.
        </p>
      ) : null}
      <ul aria-label={`Secret names of ${repo}`} className="flex flex-col divide-y">
        {listed.map((env) => (
          <SecretRow key={env.name} repo={repo} name={env.name} saved={savedOf(env.name)} required={env.required} purpose={env.purpose} />
        ))}
        {unlisted.map((s) => (
          <SecretRow key={s.name} repo={repo} name={s.name} saved={s} required={false} purpose={listed.length > 0 ? "Not in the recipe, so setup does not get it." : ""} />
        ))}
      </ul>
      {listed.length === 0 ? <SecretForm repo={repo} name={null} /> : null}
    </section>
  );
}

function SecretRow({ repo, name, saved, required, purpose }: { repo: RepoFullName; name: string; saved: RepoSecretInfo | null; required: boolean; purpose: string }) {
  return (
    <li aria-label={name} className="flex flex-col gap-1 py-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-xs">{name}</span>
        {required ? <Badge variant="secondary">Required</Badge> : null}
        {saved ? <Badge>Set</Badge> : required ? <Badge variant="destructive">Missing</Badge> : <Badge variant="outline">Not set</Badge>}
        {saved ? (
          <span className="text-xs text-muted-foreground">
            Updated <LocalTime iso={saved.updatedAt.toISOString()} />.
          </span>
        ) : null}
      </div>
      {purpose ? <p className="text-xs text-muted-foreground">{purpose}</p> : null}
      <div className="flex flex-wrap items-center gap-2">
        <SecretForm repo={repo} name={name} />
        {saved ? (
          <form action={deleteSecret}>
            <input type="hidden" name="repo" value={repo} />
            <input type="hidden" name="name" value={name} />
            <input type="hidden" name="requestId" value={randomUUID()} />
            <Button type="submit" variant="outline" size="sm" aria-label={`Delete ${name} of ${repo}`}>
              Delete
            </Button>
          </form>
        ) : null}
      </div>
    </li>
  );
}

function SecretForm({ repo, name }: { repo: RepoFullName; name: string | null }) {
  const label = name ?? "a new secret";
  return (
    <form action={saveSecret} className="flex flex-wrap items-center gap-2">
      <input type="hidden" name="repo" value={repo} />
      <input type="hidden" name="requestId" value={randomUUID()} />
      {name ? (
        <input type="hidden" name="name" value={name} />
      ) : (
        <Input name="name" required pattern="[A-Za-z_][A-Za-z0-9_]*" maxLength={128} autoComplete="off" spellCheck={false} placeholder="NAME" aria-label={`Name of a new secret of ${repo}`} className="h-8 w-48 font-mono text-xs" />
      )}
      <Input
        name="value"
        type="password"
        required
        autoComplete="new-password"
        spellCheck={false}
        placeholder="Value"
        aria-label={`Value of ${label} of ${repo}`}
        className="h-8 w-56 font-mono text-xs"
      />
      <Button type="submit" size="sm" aria-label={`Save ${label} of ${repo}`}>
        Save
      </Button>
    </form>
  );
}

const shortHash = (hash: string) => hash.slice(0, 12);

const jobLink = (job: string, label = "Open the job") => (
  <Link href={jobPath(job)} className="underline underline-offset-4">
    {label}
  </Link>
);

function Onboarding({ repo, read, job }: { repo: RepoFullName; read: RepoRecipe | null; job: OnboardingJobView | null }) {
  const state = onboardingStateOf(read && { hash: read.recipe?.hash ?? null, error: read.error, readAt: read.readAt }, job);
  const at = read ? (
    <>
      Read <LocalTime iso={read.readAt.toISOString()} /> at main <span className="font-mono">{read.mainSha.slice(0, 7)}</span>.
    </>
  ) : null;
  let tone = "text-muted-foreground";
  let line: ReactNode;
  switch (state.kind) {
    case "unread":
      line = "Recipe not read yet.";
      break;
    case "ready":
      line = (
        <>
          Ready. Recipe <span className="font-mono">{shortHash(state.hash)}</span>. {at}
        </>
      );
      break;
    case "invalid":
      tone = "text-destructive";
      line = (
        <>
          Recipe invalid: {state.error}{" "}
          {state.kept ? (
            <>
              Last good recipe kept (<span className="font-mono">{shortHash(state.kept)}</span>).{" "}
            </>
          ) : null}
          {at}
        </>
      );
      break;
    case "needs_recipe":
      line = (
        <>
          Needs a recipe: main has no {RECIPE_PATH}. {at}
        </>
      );
      break;
    case "writing":
      line = <>The factory is writing the recipe. {jobLink(state.job)}.</>;
      break;
    case "needs_answer":
      line = <>The onboarding job needs your answer. {jobLink(state.job)}.</>;
      break;
    case "pr_open":
      line = (
        <>
          Recipe{" "}
          <a href={state.pr.url} className="underline underline-offset-4">
            PR #{state.pr.number}
          </a>{" "}
          open for your review. {jobLink(state.job)}.
        </>
      );
      break;
    case "landing":
      line = <>Recipe PR merged; reading main. {jobLink(state.job)}.</>;
      break;
    case "failed":
      tone = "text-destructive";
      line = (
        <>
          {state.pruned ? (
            <>
              Onboarding failed and its job was pruned. Commit <span className="font-mono">{RECIPE_PATH}</span> by hand.
            </>
          ) : (
            <>
              Onboarding failed. {jobLink(state.job)} to retry it, or commit <span className="font-mono">{RECIPE_PATH}</span> by hand.
            </>
          )}
        </>
      );
      break;
    default:
      state satisfies never;
  }
  return (
    <section aria-label={`Onboarding of ${repo}`} data-onboarding={state.kind}>
      <p className={`text-xs ${tone}`}>{line}</p>
    </section>
  );
}

const ON_BASE = "Jobs start from the base snapshot.";

/**
 * The repo's newest warm snapshot build and, when that is not the one jobs use, the ready one they do. A ready snapshot
 * built on an older base is shown as stale, since jobs never start from it. Jobs run setup either way, so a warm snapshot
 * only makes setup faster.
 */
function WarmState({ repo, hasRecipe, overview }: { repo: RepoFullName; hasRecipe: boolean; overview: WarmSnapshotOverview | null }) {
  const newest = overview?.newest ?? null;
  const ready = overview?.ready ?? null;
  const stale = overview?.stale ?? null;
  const readyLine = ready ? (
    <>
      Ready: key <span className="font-mono">{shortHash(ready.warmKey)}</span>, built <LocalTime iso={ready.finishedAt.toISOString()} /> at main <span className="font-mono">{ready.mainSha.slice(0, 7)}</span>.
    </>
  ) : null;
  const staleLine = stale ? (
    <>
      Key <span className="font-mono">{shortHash(stale.warmKey)}</span> was built on an older base, so jobs start from the base snapshot until a rebuild finishes.
    </>
  ) : null;
  const inUse = readyLine ?? staleLine ?? ON_BASE;
  let state: "none" | "building" | "ready" | "stale" | "failed" = "none";
  let line: ReactNode = hasRecipe ? `No warm snapshot yet. ${ON_BASE}` : `No recipe, so no warm snapshot. ${ON_BASE}`;
  if (newest?.status === "building") {
    state = "building";
    line = (
      <>
        Building since <LocalTime iso={newest.startedAt.toISOString()} /> at main <span className="font-mono">{newest.mainSha.slice(0, 7)}</span>. {inUse}
      </>
    );
  } else if (newest?.status === "failed") {
    state = "failed";
    line = (
      <>
        Last build failed <LocalTime iso={newest.finishedAt.toISOString()} />. {inUse}
      </>
    );
  } else if (ready) {
    state = "ready";
    line = readyLine;
  } else if (stale) {
    state = "stale";
    line = staleLine;
  }
  return (
    <section aria-label={`Warm snapshot of ${repo}`} data-warm-snapshot={state} className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className={`min-w-0 flex-1 text-xs ${state === "failed" ? "text-destructive" : "text-muted-foreground"}`}>
          <span className="font-medium">Warm snapshot.</span> {line}
        </p>
        {hasRecipe ? (
          <form action={rebuildWarmSnapshot}>
            <input type="hidden" name="repo" value={repo} />
            <input type="hidden" name="requestId" value={randomUUID()} />
            <Button type="submit" variant="ghost" size="sm" aria-label={`Rebuild warm snapshot of ${repo}`}>
              Rebuild
            </Button>
          </form>
        ) : null}
      </div>
      {newest?.status === "failed" ? <pre className="max-h-32 overflow-auto rounded-md bg-muted px-2 py-1.5 font-mono text-xs whitespace-pre-wrap break-words">{newest.error}</pre> : null}
    </section>
  );
}

function Available({ repos, reach }: { repos: RepoRow[]; reach: Reach }) {
  if (reach.kind === "no_app") {
    return (
      <Empty className="border">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <PlugIcon />
          </EmptyMedia>
          <EmptyTitle>No GitHub App yet</EmptyTitle>
          <EmptyDescription>
            The factory adds repositories its GitHub App is installed on. <Link href="/setup/github-app" className="underline underline-offset-4">Create the GitHub App</Link> first.
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }
  if (reach.kind === "unreachable") {
    return (
      <Alert variant="destructive">
        <AlertTitle>GitHub did not answer</AlertTitle>
        <AlertDescription>
          The repositories the App can reach could not be listed, so none can be added right now. Reload to try again. {reach.error}
        </AlertDescription>
      </Alert>
    );
  }
  const addable = reach.repos.filter((candidate) => !repos.some((repo) => sameRepo(repo.fullName, candidate.fullName)));
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2>Available to add</h2>
        </CardTitle>
        <CardDescription>
          Repositories the GitHub App is installed on. To reach another, <Link href="/setup/github-app" className="underline underline-offset-4">install the App on it</Link>.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {addable.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {reach.repos.length === 0 ? "The GitHub App is not installed on any repository yet." : "Every repository the GitHub App can reach is registered."}
          </p>
        ) : (
          <ul aria-label="Repositories available to add" className="flex flex-col divide-y">
            {addable.map((repo) => (
              <AddRow key={repo.fullName} repo={repo} />
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

function AddRow({ repo }: { repo: ReachableRepo }) {
  return (
    <li aria-label={repo.fullName} className="flex flex-wrap items-center justify-between gap-2 py-2">
      <div className="flex items-center gap-2">
        <span className="font-mono text-sm">{repo.fullName}</span>
        {repo.private ? <Badge variant="secondary">Private</Badge> : null}
      </div>
      <form action={addRepository}>
        <input type="hidden" name="repo" value={repo.fullName} />
        <input type="hidden" name="requestId" value={randomUUID()} />
        <Button type="submit" size="sm" aria-label={`Add ${repo.fullName}`}>
          Add
        </Button>
      </form>
    </li>
  );
}

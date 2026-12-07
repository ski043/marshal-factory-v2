import { listRepos, type RepoRow } from "@factory/db";
import type { ReachableRepo } from "@factory/github";
import { PlugIcon } from "lucide-react";
import Link from "next/link";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { requireCan } from "../../../principal";
import { db } from "../../../services";
import { addRepository, setRepositoryEnabled } from "./actions";
import { type Reach, reachableRepos, sameRepo } from "./reach";
import { noticeOf } from "./result";

export const dynamic = "force-dynamic";

export default async function RepositoriesPage({ searchParams }: { searchParams: Promise<{ result?: string | string[]; repo?: string | string[] }> }) {
  await requireCan("change_settings");
  const { result, repo } = await searchParams;
  const notice = noticeOf(result, repo);
  const [registered, reach] = await Promise.all([listRepos(db().db), reachableRepos()]);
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
      <Registered repos={registered} reach={reach} />
      <Available repos={registered} reach={reach} />
    </main>
  );
}

function Registered({ repos, reach }: { repos: RepoRow[]; reach: Reach }) {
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
              <li key={repo.fullName} aria-label={repo.fullName} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-sm">{repo.fullName}</span>
                  {repo.enabled ? <Badge>Enabled</Badge> : <Badge variant="outline">Disabled</Badge>}
                  {lost(repo) ? <Badge variant="destructive">GitHub App has no access</Badge> : null}
                </div>
                <form action={setRepositoryEnabled}>
                  <input type="hidden" name="repo" value={repo.fullName} />
                  <input type="hidden" name="enabled" value={String(!repo.enabled)} />
                  <Button type="submit" variant="outline" size="sm" aria-label={`${repo.enabled ? "Disable" : "Enable"} ${repo.fullName}`}>
                    {repo.enabled ? "Disable" : "Enable"}
                  </Button>
                </form>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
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
        <Button type="submit" size="sm" aria-label={`Add ${repo.fullName}`}>
          Add
        </Button>
      </form>
    </li>
  );
}

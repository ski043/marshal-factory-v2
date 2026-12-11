import { can, chooseHarness, repoHarness, setupRemaining, workspaceHarness } from "@factory/core";
import { newestBaseSnapshotOverview, listConnections, listRepos, loadSettings } from "@factory/db";
import { GitBranchIcon } from "lucide-react";
import Link from "next/link";
import { randomUUID } from "node:crypto";
import { BaseSnapshotCard } from "@/components/base-snapshot-card";
import { Board } from "@/components/board/board";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { requirePrincipal } from "../../principal";
import { db } from "../../services";
import { setupSteps } from "../../setup-steps";
import { NewJobForm } from "./new-job-form";

export const dynamic = "force-dynamic";

const baseNotice = (base: string | string[] | undefined) => (base === "started" || base === "not_started" ? base : null);

export default async function Home({ searchParams }: { searchParams: Promise<{ base?: string | string[] }> }) {
  const me = await requirePrincipal();
  const { base } = await searchParams;
  const [connections, repos, overview, steps, settings] = await Promise.all([listConnections(db().db), listRepos(db().db), newestBaseSnapshotOverview(db().db), setupSteps(), loadSettings(db().db)]);
  const remaining = setupRemaining(steps);
  const mayChangeSettings = can(me.role, "change_settings");
  const connected = Object.fromEntries(connections.map((row) => [row.provider, row.method]));
  const enabled = repos.filter((repo) => repo.enabled).map((repo) => ({ fullName: repo.fullName, preset: chooseHarness([repoHarness(repo.policy), workspaceHarness(settings)]) }));
  return (
    <main className="flex flex-col gap-8 px-4 py-8">
      <div className="flex w-full max-w-3xl flex-col gap-4">
        {mayChangeSettings && remaining > 0 ? (
          <p className="text-sm text-muted-foreground" data-setup-remaining={remaining}>
            {remaining} setup {remaining === 1 ? "step is" : "steps are"} left.{" "}
            <Link href="/setup" className="text-foreground underline underline-offset-4">
              Open the setup checklist
            </Link>
          </p>
        ) : null}
        {mayChangeSettings ? <BaseSnapshotCard overview={overview} notice={baseNotice(base)} /> : null}
        {enabled.length > 0 ? (
          <NewJobForm submissionId={randomUUID()} repos={enabled} connected={connected} preset={workspaceHarness(settings)} />
        ) : (
          <Empty className="border">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <GitBranchIcon />
              </EmptyMedia>
              <EmptyTitle>No repository to work on</EmptyTitle>
              <EmptyDescription>
                Add one on the <Link href="/repos">Repositories</Link> page.
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        )}
      </div>
      <Board />
    </main>
  );
}

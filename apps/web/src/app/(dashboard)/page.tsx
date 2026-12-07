import { newestBaseSnapshotOverview, listConnections, listRepos } from "@factory/db";
import { GitBranchIcon } from "lucide-react";
import { randomUUID } from "node:crypto";
import { BaseSnapshotCard } from "@/components/base-snapshot-card";
import { Board } from "@/components/board/board";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { requireOwner } from "../../owner";
import { db } from "../../services";
import { NewJobForm } from "./new-job-form";

export const dynamic = "force-dynamic";

const baseNotice = (base: string | string[] | undefined) => (base === "started" || base === "not_started" ? base : null);

export default async function Home({ searchParams }: { searchParams: Promise<{ base?: string | string[] }> }) {
  await requireOwner();
  const { base } = await searchParams;
  const [connections, repos, overview] = await Promise.all([listConnections(db().db), listRepos(db().db), newestBaseSnapshotOverview(db().db)]);
  const connected = connections.map((row) => row.provider);
  const enabled = repos.filter((repo) => repo.enabled).map((repo) => repo.fullName);
  return (
    <main className="flex flex-col gap-8 px-4 py-8">
      <div className="flex w-full max-w-3xl flex-col gap-4">
        <BaseSnapshotCard overview={overview} notice={baseNotice(base)} />
        {enabled.length > 0 ? (
          <NewJobForm submissionId={randomUUID()} repos={enabled} connected={connected} />
        ) : (
          <Empty className="border">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <GitBranchIcon />
              </EmptyMedia>
              <EmptyTitle>No repository to work on</EmptyTitle>
              <EmptyDescription>Set FACTORY_DEMO_REPO on the web service and redeploy to register one.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        )}
      </div>
      <Board />
    </main>
  );
}

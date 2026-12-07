import { listConnections, listRepos } from "@factory/db";
import { GitBranchIcon } from "lucide-react";
import Link from "next/link";
import { randomUUID } from "node:crypto";
import { Board } from "@/components/board/board";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { requireOwner } from "../../owner";
import { db } from "../../services";
import { NewJobForm } from "./new-job-form";

export const dynamic = "force-dynamic";

export default async function Home() {
  await requireOwner();
  const [connections, repos] = await Promise.all([listConnections(db().db), listRepos(db().db)]);
  const connected = connections.map((row) => row.provider);
  const enabled = repos.filter((repo) => repo.enabled).map((repo) => repo.fullName);
  return (
    <main className="flex flex-col gap-8 px-4 py-8">
      <div className="w-full max-w-3xl">
        {enabled.length > 0 ? (
          <NewJobForm submissionId={randomUUID()} repos={enabled} connected={connected} />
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

import { listJobs } from "@factory/db";
import { InboxIcon } from "lucide-react";
import Link from "next/link";
import { randomUUID } from "node:crypto";
import { RelativeTime } from "@/components/local-time";
import { StageBadge } from "@/components/stage-badge";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { jobPath } from "../../jobs/start-job";
import { formatUsd } from "../../live/format";
import { requireOwner } from "../../owner";
import { db, demoRepo } from "../../services";
import { NewJobForm } from "./new-job-form";

export const dynamic = "force-dynamic";

export default async function Home() {
  await requireOwner();
  const jobs = await listJobs(db().db);
  return (
    <main className="mx-auto flex max-w-3xl flex-col gap-10 px-4 py-10">
      <NewJobForm submissionId={randomUUID()} repo={demoRepo()} />
      <section className="flex flex-col gap-3" aria-labelledby="jobs">
        <h2 id="jobs" className="text-sm font-medium text-muted-foreground">
          Jobs
        </h2>
        {jobs.length === 0 ? (
          <Empty className="border border-dashed">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <InboxIcon />
              </EmptyMedia>
              <EmptyTitle>No jobs yet</EmptyTitle>
              <EmptyDescription>Start one above. It shows up here as soon as it is claimed.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <ul className="divide-y overflow-hidden rounded-xl border bg-card">
            {jobs.map((job) => (
              <li key={job.id}>
                <Link href={jobPath(job.id)} className="flex items-center gap-4 px-4 py-3 transition-colors hover:bg-muted/50">
                  <div className="flex min-w-0 flex-1 flex-col gap-1">
                    <span className="truncate text-sm font-medium">{job.title}</span>
                    <span className="flex items-center gap-2 text-xs text-muted-foreground">
                      <RelativeTime iso={job.lastActivityAt.toISOString()} />
                      {job.costUsd !== null ? <span className="tabular-nums">{formatUsd(job.costUsd)}</span> : null}
                    </span>
                  </div>
                  <StageBadge stage={job.stage} />
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>
    </main>
  );
}

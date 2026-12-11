import { JobId } from "@factory/core";
import { loadPrunedJob, resolveActors } from "@factory/db";
import { ArrowLeftIcon } from "lucide-react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ActorNamesProvider } from "@/components/activity/actor-names";
import { jobTabOf } from "@/components/job/job-tab";
import { PrunedJobSummary } from "@/components/job/pruned-job";
import { loadJobView } from "../../../../live/job-view";
import { requirePrincipal } from "../../../../principal";
import { db } from "../../../../services";
import { JobLive } from "./job-live";

export const dynamic = "force-dynamic";

export default async function JobPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ tab?: string | string[] }> }) {
  await requirePrincipal();
  const job = JobId.safeParse(decodeURIComponent((await params).id));
  if (!job.success) notFound();
  const readAt = new Date();
  const view = await loadJobView(db().db, job.data);
  if (!view) {
    const pruned = await loadPrunedJob(db().db, job.data);
    if (!pruned) notFound();
    return (
      <Frame>
        <PrunedJobSummary job={pruned} />
      </Frame>
    );
  }
  const names = await resolveActors(db().db, [...new Set(view.activity.map((a) => a.actor))]);
  return (
    <Frame>
      <ActorNamesProvider names={names}>
        <JobLive job={job.data} initial={view} initialTab={jobTabOf((await searchParams).tab)} readAt={readAt.getTime()} />
      </ActorNamesProvider>
    </Frame>
  );
}

function Frame({ children }: { children: React.ReactNode }) {
  return (
    <main className="mx-auto flex max-w-3xl flex-col gap-6 px-4 py-8">
      <Link href="/" className="flex w-fit items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground">
        <ArrowLeftIcon className="size-3.5" />
        Jobs
      </Link>
      {children}
    </main>
  );
}

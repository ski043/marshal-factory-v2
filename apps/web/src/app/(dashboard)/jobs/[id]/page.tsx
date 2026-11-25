import { JobId } from "@factory/core";
import { ArrowLeftIcon } from "lucide-react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { loadJobView } from "../../../../live/job-view";
import { requireOwner } from "../../../../owner";
import { db } from "../../../../services";
import { JobLive } from "./job-live";

export const dynamic = "force-dynamic";

export default async function JobPage({ params }: { params: Promise<{ id: string }> }) {
  await requireOwner();
  const job = JobId.safeParse(decodeURIComponent((await params).id));
  if (!job.success) notFound();
  const view = await loadJobView(db().db, job.data);
  if (!view) notFound();
  return (
    <main className="mx-auto flex max-w-3xl flex-col gap-6 px-4 py-8">
      <Link href="/" className="flex w-fit items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground">
        <ArrowLeftIcon className="size-3.5" />
        Jobs
      </Link>
      <JobLive job={job.data} initial={view} />
    </main>
  );
}

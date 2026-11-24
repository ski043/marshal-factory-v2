import { isTerminalTurn, JobId } from "@factory/core";
import { readJobFeed, revivalDecision } from "@factory/db";
import { ArrowLeftIcon } from "lucide-react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { FEED_PAGE } from "../../../../live/feed-stream";
import { EMPTY_VIEW, foldFeed, latestTurn, type JobView } from "../../../../live/timeline";
import { requireOwner } from "../../../../owner";
import { db, tasks } from "../../../../services";
import { JobLive } from "./job-live";

export const dynamic = "force-dynamic";

async function initialView(job: JobId): Promise<JobView> {
  let view = EMPTY_VIEW;
  let page = await readJobFeed(db().db, job, undefined, FEED_PAGE);
  view = foldFeed(view, page.events);
  while (page.events.length === FEED_PAGE) {
    page = await readJobFeed(db().db, job, page.cursor, FEED_PAGE);
    view = foldFeed(view, page.events);
  }
  return view;
}

async function resumable(view: JobView): Promise<boolean> {
  const turn = latestTurn(view);
  if (!turn || isTerminalTurn(turn.state)) return false;
  try {
    return (await revivalDecision(db().db, await tasks(), turn.id)).kind === "dispatch";
  } catch (error) {
    console.error(JSON.stringify({ level: "warn", component: "web", msg: "could not ask Render for the run's status", error: String(error) }));
    return false;
  }
}

export default async function JobPage({ params }: { params: Promise<{ id: string }> }) {
  await requireOwner();
  const job = JobId.safeParse(decodeURIComponent((await params).id));
  if (!job.success) notFound();
  const view = await initialView(job.data);
  if (view.events === 0) notFound();
  return (
    <main className="mx-auto flex max-w-3xl flex-col gap-6 px-4 py-8">
      <Link href="/" className="flex w-fit items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground">
        <ArrowLeftIcon className="size-3.5" />
        Jobs
      </Link>
      <JobLive job={job.data} initial={view} resumable={await resumable(view)} />
    </main>
  );
}

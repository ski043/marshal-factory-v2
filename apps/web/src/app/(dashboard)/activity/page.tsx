import { listActivity, resolveActors } from "@factory/db";
import { ChevronDownIcon, HistoryIcon } from "lucide-react";
import Link from "next/link";
import { ActivityList } from "@/components/activity/activity-list";
import { ActivityLive } from "@/components/activity/activity-live";
import { ActorNamesProvider } from "@/components/activity/actor-names";
import { buttonVariants } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { requirePrincipal } from "../../../principal";
import { db } from "../../../services";

export const dynamic = "force-dynamic";

const PAGE = 50;

const beforeOf = (value: string | string[] | undefined): number | undefined => {
  const n = Number(Array.isArray(value) ? value[0] : value);
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
};

export default async function ActivityPage({ searchParams }: { searchParams: Promise<{ before?: string | string[] }> }) {
  await requirePrincipal();
  const before = beforeOf((await searchParams).before);
  const page = await listActivity(db().db, { before, limit: PAGE });
  const names = await resolveActors(db().db, page.actors);
  return (
    <main className="mx-auto flex max-w-3xl flex-col gap-6 px-4 py-8">
      <header className="flex flex-col gap-1">
        <h1 className="text-xl font-semibold tracking-tight">Activity</h1>
        <p className="text-sm text-muted-foreground">Who did what, newest first, across every job.</p>
      </header>
      {before === undefined ? <ActivityLive newest={Number(page.entries[0]?.key ?? 0)} /> : null}
      {page.entries.length === 0 ? (
        <Empty className="border">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <HistoryIcon />
            </EmptyMedia>
            <EmptyTitle>No activity yet</EmptyTitle>
            <EmptyDescription>Filing a job, answering, steering, stopping and merging show up here.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <ActorNamesProvider names={names}>
          <ActivityList entries={page.entries} label="Activity" />
        </ActorNamesProvider>
      )}
      {page.next !== null ? (
        <Link href={`/activity?before=${page.next}`} className={buttonVariants({ variant: "ghost", size: "sm", className: "self-center" })}>
          <ChevronDownIcon data-icon="inline-start" />
          Older
        </Link>
      ) : null}
    </main>
  );
}

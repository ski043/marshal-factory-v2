import { awakeSeconds, cursorText, HARNESS_IDS, HARNESSES, harnessLine, jobPath, SOURCES, STAGE_GROUPS } from "@factory/core";
import { listJobs, listRepos } from "@factory/db";
import { ChevronDownIcon, ListIcon } from "lucide-react";
import Link from "next/link";
import { FilterSelect, PeriodFields } from "@/components/list-filters";
import { LocalTime } from "@/components/local-time";
import { ComputeCell, ModelPriceCell, TokensCell } from "@/components/spend-cells";
import { StageBadge } from "@/components/stage-badge";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { NativeSelectOptGroup, NativeSelectOption } from "@/components/ui/native-select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { jobsViewOf, type SearchParams } from "../../../list-query";
import { requirePrincipal } from "../../../principal";
import { db } from "../../../services";

export const dynamic = "force-dynamic";

const PAGE = 50;

const SOURCE_LABEL: Record<(typeof SOURCES)[number], string> = { dashboard: "Dashboard", github: "GitHub", linear: "Linear", slack: "Slack", onboarding: "Onboarding" };

export default async function JobsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  await requirePrincipal();
  const now = new Date();
  const view = jobsViewOf(await searchParams, now);
  const [page, repos] = await Promise.all([listJobs(db().db, { filter: view.filter, after: view.after, limit: PAGE }), listRepos(db().db)]);
  const value = (key: string) => view.readParams.get(key) ?? "";
  const pageHref = (after: string | null) => {
    const params = new URLSearchParams(view.readParams);
    if (after !== null) params.set("after", after);
    const query = params.toString();
    return query ? `/jobs?${query}` : "/jobs";
  };
  return (
    <main className="mx-auto flex max-w-6xl flex-col gap-6 px-4 py-8">
      <header className="flex flex-col gap-1">
        <h1 className="text-xl font-semibold tracking-tight">Jobs</h1>
        <p className="text-sm text-muted-foreground">Every job, newest claim first. The period filters on each job&apos;s last activity: its last stage move or turn.</p>
      </header>
      <form action="/jobs" aria-label="Filters" className="flex flex-wrap items-end gap-3">
        <FilterSelect name="stage" label="Stage" value={value("stage")}>
          <NativeSelectOption value="">Any stage</NativeSelectOption>
          {Object.entries(STAGE_GROUPS).map(([id, { label }]) => (
            <NativeSelectOption key={id} value={id}>
              {label}
            </NativeSelectOption>
          ))}
        </FilterSelect>
        <FilterSelect name="repo" label="Repository" value={value("repo")}>
          <NativeSelectOption value="">Any repository</NativeSelectOption>
          {repos.map((repo) => (
            <NativeSelectOption key={repo.fullName} value={repo.fullName}>
              {repo.fullName}
            </NativeSelectOption>
          ))}
        </FilterSelect>
        <FilterSelect name="harness" label="Agent" value={value("harness")}>
          <NativeSelectOption value="">Any agent</NativeSelectOption>
          {HARNESS_IDS.map((id) => (
            <NativeSelectOption key={id} value={id}>
              {HARNESSES[id].label}
            </NativeSelectOption>
          ))}
        </FilterSelect>
        <FilterSelect name="model" label="Model" value={value("model")}>
          <NativeSelectOption value="">Any model</NativeSelectOption>
          <NativeSelectOption value="default">The agent&apos;s default</NativeSelectOption>
          {HARNESS_IDS.filter((id) => HARNESSES[id].models.length > 0).map((id) => (
            <NativeSelectOptGroup key={id} label={HARNESSES[id].label}>
              {HARNESSES[id].models.map((model) => (
                <NativeSelectOption key={model.id} value={model.id}>
                  {model.label}
                </NativeSelectOption>
              ))}
            </NativeSelectOptGroup>
          ))}
        </FilterSelect>
        <FilterSelect name="source" label="Source" value={value("source")}>
          <NativeSelectOption value="">Any source</NativeSelectOption>
          {SOURCES.map((source) => (
            <NativeSelectOption key={source} value={source}>
              {SOURCE_LABEL[source]}
            </NativeSelectOption>
          ))}
        </FilterSelect>
        <PeriodFields choice={view.choice} from={view.readParams.get("from") ?? undefined} to={view.readParams.get("to") ?? undefined} all="Any time" />
        <div className="flex gap-2">
          <Button type="submit" size="sm">
            Apply
          </Button>
          <Link href="/jobs" className={buttonVariants({ variant: "ghost", size: "sm" })}>
            Clear
          </Link>
        </div>
      </form>
      {page.rows.length === 0 ? (
        <Empty className="border">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <ListIcon />
            </EmptyMedia>
            <EmptyTitle>No jobs match</EmptyTitle>
            <EmptyDescription>{view.readParams.size > 0 ? "Clear a filter or pick a longer period." : "Jobs show up here once they are filed."}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <Table aria-label="Jobs">
          <TableHeader>
            <TableRow>
              <TableHead>Title</TableHead>
              <TableHead>Repository</TableHead>
              <TableHead>Agent and model</TableHead>
              <TableHead>Stage</TableHead>
              <TableHead className="text-right">Model spend</TableHead>
              <TableHead className="text-right" title="An estimate: the sandbox's awake time at the sandbox rate">
                Compute
              </TableHead>
              <TableHead className="text-right">Tokens</TableHead>
              <TableHead>Last activity</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {page.rows.map((row) => (
              <TableRow key={row.id} data-job={row.id}>
                <TableCell className="max-w-72 truncate font-medium">
                  <Link href={jobPath(row.id)} className="underline-offset-4 hover:underline" title={row.title}>
                    {row.title}
                  </Link>
                </TableCell>
                <TableCell className="text-muted-foreground">{row.repo}</TableCell>
                <TableCell>{harnessLine(row)}</TableCell>
                <TableCell className="space-x-1">
                  <StageBadge stage={row.stage} />
                  {row.archivedAt ? <Badge variant="outline">archived</Badge> : null}
                </TableCell>
                <ModelPriceCell model={row.spend.model} />
                <ComputeCell seconds={awakeSeconds(row.spend.awake, now.getTime())} />
                <TokensCell tokens={row.spend.model.tokens} />
                <TableCell>
                  <LocalTime iso={row.lastActivityAt.toISOString()} format="day" className="text-muted-foreground" />
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      <nav aria-label="Pages" className="flex justify-center gap-2">
        {view.after !== null ? (
          <Link href={pageHref(null)} className={buttonVariants({ variant: "ghost", size: "sm" })}>
            Newest
          </Link>
        ) : null}
        {page.next !== null ? (
          <Link href={pageHref(cursorText(page.next))} className={buttonVariants({ variant: "ghost", size: "sm" })}>
            <ChevronDownIcon data-icon="inline-start" />
            Older
          </Link>
        ) : null}
      </nav>
    </main>
  );
}

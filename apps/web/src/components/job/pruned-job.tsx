import { awakeSeconds } from "@factory/core";
import type { PrunedJob } from "@factory/db";
import { Spend } from "@/components/spend";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

const day = (at: Date) => at.toISOString().slice(0, 10);

export function PrunedJobSummary({ job }: { job: PrunedJob }) {
  const rows: [string, React.ReactNode][] = [
    ["Repository", job.repo],
    ["Agent", job.model ? `${job.harness} · ${job.model}` : job.harness],
    ["Ended", `${job.stage} on ${day(job.finishedAt)}, after ${job.attempts === 1 ? "1 attempt" : `${job.attempts} attempts`}`],
    ["Pull request", job.pr ? <a href={job.pr.url} className="underline underline-offset-2">#{job.pr.number}</a> : "None"],
    ["Turns", String(job.turns)],
    ["Spend", <Spend model={job.spend.model} computeSeconds={awakeSeconds(job.spend.awake, job.prunedAt.getTime())} empty="No cost" />],
  ];
  return (
    <Card>
      <CardHeader>
        <CardTitle>{job.title}</CardTitle>
        <CardDescription>
          Archived on {day(job.archivedAt)}. Its timeline was deleted on {day(job.prunedAt)}, so only this summary is left.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 text-sm">
          {rows.map(([label, value]) => (
            <div key={label} className="contents">
              <dt className="text-muted-foreground">{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      </CardContent>
    </Card>
  );
}

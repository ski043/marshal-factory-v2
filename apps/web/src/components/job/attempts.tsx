"use client";

import { GitPullRequestIcon } from "lucide-react";
import { StageBadge } from "@/components/stage-badge";
import { cn } from "@/lib/utils";
import { computeSeconds } from "@factory/core";
import { Spend } from "@/components/spend";
import { FAILURE_TEXT, outcomeText } from "../../live/format";
import { type AttemptRow, attemptsOf, type JobView } from "../../live/timeline";
import { useNow } from "../../live/use-now";

const day = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

function Sandbox({ until, now }: { until: string | null; now: number | null }) {
  if (until === null || now === null) return null;
  return new Date(until).getTime() > now ? <span>Sandbox kept until {day.format(new Date(until))}</span> : <span className="text-muted-foreground/70">Sandbox expired</span>;
}

function Ended({ row, repo }: { row: AttemptRow; repo: string | null }) {
  if (!row.cause) return null;
  const text = row.cause === "turn_failed" && row.outcome ? `${FAILURE_TEXT.turn_failed}: ${outcomeText(row.outcome, repo)}` : FAILURE_TEXT[row.cause];
  return <span className="text-destructive">{text}</span>;
}

export function Attempts({ view }: { view: JobView }) {
  const now = useNow();
  if (view.earlier.length === 0) return null;
  return (
    <section aria-label="Attempts" className="flex flex-col rounded-lg border text-sm">
      <h2 className="px-3 pt-2.5 pb-1.5 text-xs font-medium text-muted-foreground">Attempts</h2>
      <ol className="flex flex-col divide-y">
        {attemptsOf(view).map((row) => {
          const current = row.n === view.attempt;
          return (
            <li key={row.n} className={cn("flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-xs", current && "bg-muted/40")}>
              <span className="w-20 shrink-0 font-medium text-foreground">Attempt {row.n}</span>
              {current ? <StageBadge stage={view.stage} /> : null}
              <Ended row={row} repo={view.repo} />
              {row.pr ? (
                <a href={row.pr.url} target="_blank" rel="noreferrer" className="flex items-center gap-1 font-medium text-foreground underline-offset-4 hover:underline">
                  <GitPullRequestIcon aria-hidden className="size-3" />#{row.pr.number}
                  {row.pr.closedBy ? <span className="font-normal text-muted-foreground">{row.pr.closedBy === "factory" ? "superseded" : "closed on GitHub"}</span> : null}
                </a>
              ) : null}
              <span className="ms-auto flex items-center gap-3 text-muted-foreground tabular-nums">
                <Spend model={row.model} computeSeconds={now === null ? null : computeSeconds(row.clock, now)} empty="No cost" />
                <Sandbox until={row.keepSandboxUntil} now={now} />
              </span>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

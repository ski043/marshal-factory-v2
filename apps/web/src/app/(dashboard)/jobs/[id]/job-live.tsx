"use client";

import { isAfter, isTerminalTurn, JOB_START, jobActions, parseCursor } from "@factory/core";
import { ChevronUpIcon, GitPullRequestIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useTransition } from "react";
import { JobActivity } from "@/components/activity/job-activity";
import { Attempts } from "@/components/job/attempts";
import { CommandBox } from "@/components/job/command-box";
import { DriverBar } from "@/components/job/driver-bar";
import { useMe } from "@/components/me";
import { RetryPanel } from "@/components/job/retry-form";
import { StageBadge } from "@/components/stage-badge";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { WaitingForSlot } from "@/components/waiting-for-slot";
import { cn } from "@/lib/utils";
import { formatUsd, outcomeText, STATE_TEXT } from "../../../../live/format";
import { actsOf, jobCost, jobTotal, type JobView, latestTurn, openQuestion, type TurnSummary } from "../../../../live/timeline";
import type { FeedStatus } from "../../../../live/use-event-source";
import { useJobFeed } from "../../../../live/use-job-feed";
import { JobControls, MergePanel, PrControls, QuestionCard } from "./controls";
import { TimelineRow } from "./timeline-row";

const STATUS_TEXT: Record<FeedStatus, string> = { connecting: "Connecting", live: "Live", reconnecting: "Reconnecting", signed_out: "Signed out" };

function TurnStatus({ turn, repo }: { turn: TurnSummary | null; repo: string | null }) {
  if (!turn) return null;
  const live = !isTerminalTurn(turn.state);
  return (
    <span className={cn("flex items-center gap-1.5", turn.state === "failed" && "text-destructive")}>
      {live ? <Spinner className="size-3" /> : null}
      {STATE_TEXT[turn.state]}
      {turn.outcome && turn.outcome !== "done" ? <span className="text-muted-foreground">({outcomeText(turn.outcome, repo)})</span> : null}
    </span>
  );
}

function Connection({ status }: { status: FeedStatus }) {
  return (
    <span className="flex items-center gap-1.5 text-xs text-muted-foreground" aria-live="polite">
      <span className={cn("size-1.5 rounded-full transition-colors", status === "live" ? "bg-success" : "bg-muted-foreground/40")} />
      {STATUS_TEXT[status]}
    </span>
  );
}

function Header({ job, view, status }: { job: string; view: JobView; status: FeedStatus }) {
  const turn = latestTurn(view);
  const question = openQuestion(view);
  const cost = jobCost(view);
  const total = jobTotal(view);
  const answer = jobActions(actsOf(view), useMe()).answer;
  return (
    <header className="flex flex-col gap-4">
      <h1 className="text-xl font-semibold tracking-tight text-balance">{view.title}</h1>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-muted-foreground">
        <StageBadge stage={view.stage} />
        {view.attempt > 1 ? <span className="font-medium text-foreground">Attempt {view.attempt}</span> : null}
        {!turn && view.stage === "queued" ? <WaitingForSlot /> : <TurnStatus turn={turn} repo={view.repo} />}
        <span className="tabular-nums">
          {cost === null ? "No cost yet" : formatUsd(cost)}
          {view.attempt > 1 && total !== null ? <span title="Every attempt's turns"> · {formatUsd(total)} in total</span> : null}
        </span>
        {view.repo ? (
          <Badge variant="outline" className="font-mono">
            {view.repo}
          </Badge>
        ) : null}
        {view.pr ? (
          <a href={view.pr.url} target="_blank" rel="noreferrer" className="flex items-center gap-1 font-medium text-foreground underline-offset-4 hover:underline">
            <GitPullRequestIcon aria-hidden className="size-3.5" />
            PR #{view.pr.number}
          </a>
        ) : null}
        <span className="ml-auto">
          <Connection status={status} />
        </span>
      </div>
      <DriverBar job={job} view={view} />
      <CommandBox job={job} view={view} />
      {view.prompt && view.prompt !== view.title ? <p className="rounded-lg bg-muted/60 px-3 py-2 text-sm whitespace-pre-wrap text-muted-foreground">{view.prompt}</p> : null}
      {question ? <QuestionCard key={question.id} job={job} question={question} answered={view.answers[question.id]} blocked={answer !== true && answer.no === "held_by" ? answer : null} /> : <PrControls view={view} />}
      <MergePanel job={job} view={view} />
      <RetryPanel job={job} view={view} />
      <Attempts view={view} />
      <JobControls job={job} view={view} />
    </header>
  );
}

function ShowEarlier({ loadOlder }: { loadOlder: () => Promise<void> }) {
  const [pending, startTransition] = useTransition();
  return (
    <Button type="button" variant="ghost" size="sm" disabled={pending} className="press self-center" onClick={() => startTransition(loadOlder)}>
      {pending ? <Spinner data-icon="inline-start" /> : <ChevronUpIcon data-icon="inline-start" />}
      Show earlier
    </Button>
  );
}

const arrivedLive = (key: string, lastInitialKey: string | null) => lastInitialKey !== null && isAfter(parseCursor(key) ?? JOB_START, parseCursor(lastInitialKey) ?? JOB_START);

function useFollowBottom(newest: string) {
  const atBottom = useRef(true);
  useEffect(() => {
    const onScroll = () => {
      atBottom.current = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 120;
    };
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);
  useLayoutEffect(() => {
    if (atBottom.current) window.scrollTo({ top: document.documentElement.scrollHeight });
  }, [newest]);
}

export function JobLive({ job, initial }: { job: string; initial: JobView }) {
  const { view, status, lastInitialKey, loadOlder } = useJobFeed(job, initial);
  useFollowBottom(view.items.at(-1)?.key ?? "");

  return (
    <div className="flex flex-col gap-8">
      <Header job={job} view={view} status={status} />
      <JobActivity activity={view.activity} />
      {view.hasOlder ? <ShowEarlier loadOlder={loadOlder} /> : null}
      <ol className="flex flex-col" aria-label="Timeline" data-events={view.events}>
        {view.items.map((item) => (
          <li key={item.key} data-key={item.key} className={arrivedLive(item.key, lastInitialKey) ? "timeline-enter" : undefined}>
            <TimelineRow item={item} />
          </li>
        ))}
      </ol>
    </div>
  );
}

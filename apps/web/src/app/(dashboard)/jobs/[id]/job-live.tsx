"use client";

import { isAfter, isTerminalTurn, JOB_START, parseCursor } from "@factory/core";
import { ChevronUpIcon, GitPullRequestIcon, RotateCcwIcon } from "lucide-react";
import { useActionState, useEffect, useLayoutEffect, useRef, useState, useTransition } from "react";
import { StageBadge } from "@/components/stage-badge";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { WaitingForSlot } from "@/components/waiting-for-slot";
import { cn } from "@/lib/utils";
import { canResume, resumeTurn } from "../../../../jobs/actions";
import { formatUsd, outcomeText, STATE_TEXT } from "../../../../live/format";
import { jobCost, type JobView, latestTurn, type TurnSummary } from "../../../../live/timeline";
import type { FeedStatus } from "../../../../live/use-event-source";
import { useJobFeed } from "../../../../live/use-job-feed";
import { PrControls } from "./controls";
import { TimelineRow } from "./timeline-row";

const RESUME_CHECK_MS = 15_000;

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

function Resume({ turn, onResumed }: { turn: TurnSummary; onResumed: () => void }) {
  const [state, action, pending] = useActionState(async (previous: { error: string | null }, form: FormData) => {
    const result = await resumeTurn(previous, form);
    if (!result.error) onResumed();
    return result;
  }, { error: null });
  return (
    <form action={action} className="flex items-center gap-2">
      <input type="hidden" name="turn" value={turn.id} />
      {state.error ? <span className="text-xs text-destructive">{state.error}</span> : null}
      <Button type="submit" variant="outline" size="sm" disabled={pending} className="press">
        {pending ? <Spinner data-icon="inline-start" /> : <RotateCcwIcon data-icon="inline-start" />}
        Resume
      </Button>
    </form>
  );
}

function Header({ view, status, resume }: { view: JobView; status: FeedStatus; resume: React.ReactNode }) {
  const turn = latestTurn(view);
  const cost = jobCost(view);
  return (
    <header className="flex flex-col gap-4">
      <div className="flex items-start justify-between gap-4">
        <h1 className="text-xl font-semibold tracking-tight text-balance">{view.title}</h1>
        {resume}
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-muted-foreground">
        <StageBadge stage={view.stage} />
        {!turn && view.stage === "queued" ? <WaitingForSlot /> : <TurnStatus turn={turn} repo={view.repo} />}
        <span className="tabular-nums">{cost === null ? "No cost yet" : formatUsd(cost)}</span>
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
      {view.prompt && view.prompt !== view.title ? <p className="rounded-lg bg-muted/60 px-3 py-2 text-sm whitespace-pre-wrap text-muted-foreground">{view.prompt}</p> : null}
      <PrControls view={view} />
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
  const [offerResume, setOfferResume] = useState(false);
  const turn = latestTurn(view);
  const live = turn && !isTerminalTurn(turn.state) ? turn.id : null;
  useFollowBottom(view.items.at(-1)?.key ?? "");

  useEffect(() => {
    if (!live) return setOfferResume(false);
    const check = () => canResume(live).then(setOfferResume, () => {});
    void check();
    const timer = setInterval(check, RESUME_CHECK_MS);
    return () => clearInterval(timer);
  }, [live]);

  return (
    <div className="flex flex-col gap-8">
      <Header view={view} status={status} resume={offerResume && turn && live ? <Resume turn={turn} onResumed={() => setOfferResume(false)} /> : null} />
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

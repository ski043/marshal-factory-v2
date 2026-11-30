"use client";

import { type JobActions, jobActions, NOTE_MAX } from "@factory/core";
import { RotateCcwIcon, TriangleAlertIcon } from "lucide-react";
import { useActionState, useState } from "react";
import { Who } from "@/components/activity/actor-names";
import { useMe } from "@/components/me";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { type RetryJobState, retryJob } from "../../jobs/actions";
import { NO_TEXT, retryRefusedText } from "../../jobs/refusals";
import { actsOf, type JobView, retryAnswered } from "../../live/timeline";

function RetryUnderWay({ view }: { view: JobView }) {
  const retry = view.retry!;
  const next = retry.from + 1;
  return (
    <section aria-label="Retry job" aria-live="polite" className="flex flex-col gap-2 rounded-lg border px-3 py-2.5 text-sm">
      <p className="flex items-center gap-2 font-medium">
        <Spinner className="size-3.5" />
        Starting attempt {next}
      </p>
      <p className="text-pretty text-muted-foreground">
        <Who actor={retry.by} /> pressed Retry job.{" "}
        {view.pr ? `The factory closes PR #${view.pr.number} as superseded, then starts attempt ${next} from main on a fresh branch.` : `The factory starts attempt ${next} from main on a fresh branch.`}
      </p>
      {retry.note ? <blockquote className="border-l-2 border-foreground/20 pl-3 whitespace-pre-wrap break-words">{retry.note}</blockquote> : null}
    </section>
  );
}

function RetryForm({ job, view }: { job: string; view: JobView }) {
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const [state, action, pending] = useActionState(async (previous: RetryJobState, form: FormData) => {
    const next = await retryJob(previous, form);
    if (next.kind === "recorded") setRequestId(crypto.randomUUID());
    return next;
  }, { kind: "idle" });
  const offer = jobActions(actsOf(view), useMe()).retryJob;
  return <RetryFormView job={job} view={view} state={state} pending={pending} offer={offer} action={action} requestId={requestId} />;
}

interface RetryFormViewProps {
  job: string;
  view: JobView;
  state: RetryJobState;
  pending: boolean;
  offer: JobActions["retryJob"];
  action: (form: FormData) => void;
  requestId: string;
}

/** The form without its hooks. A recorded press waits until the feed answers its own request, which may be in the same read. */
export function RetryFormView({ job, view, state, pending, offer, action, requestId }: RetryFormViewProps) {
  const waiting = pending || (state.kind === "recorded" && !retryAnswered(view, state.requestId));
  const next = view.attempt + 1;
  return (
    <section aria-label="Retry job" className="flex flex-col gap-3 rounded-lg border px-3 py-3 text-sm">
      {view.retryRefused ? (
        <p role="alert" className="flex gap-2 rounded-md border border-warning/40 bg-warning/5 px-2.5 py-2 text-pretty">
          <TriangleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />
          <span className="min-w-0 break-words">
            <span className="font-medium">The last retry was refused.</span> {retryRefusedText(view.retryRefused)}
          </span>
        </p>
      ) : null}
      <form action={action} className="flex flex-col gap-2">
        <input type="hidden" name="job" value={job} />
        <input type="hidden" name="from" value={view.attempt} />
        <input type="hidden" name="requestId" value={requestId} />
        <label htmlFor="retry-note" className="flex flex-wrap items-baseline justify-between gap-x-2 font-medium">
          Retry job
          <span className="text-xs font-normal text-muted-foreground">
            Attempt {next} starts from main on a fresh branch{view.pr ? `, and PR #${view.pr.number} is closed as superseded` : ""}.
          </span>
        </label>
        <Textarea
          id="retry-note"
          name="note"
          rows={2}
          maxLength={NOTE_MAX}
          disabled={offer !== true || waiting}
          placeholder={`What should attempt ${next} do differently? (optional)`}
        />
        <div className="flex flex-wrap items-center justify-between gap-2">
          {offer !== true ? (
            <p className="text-xs text-muted-foreground">{NO_TEXT[offer.no]}</p>
          ) : state.kind === "error" ? (
            <p className="text-xs text-destructive" aria-live="polite">
              {state.message}
            </p>
          ) : null}
          <Button type="submit" size="sm" disabled={offer !== true || waiting} className="press ms-auto">
            {waiting ? <Spinner data-icon="inline-start" /> : <RotateCcwIcon data-icon="inline-start" />}
            Retry job
          </Button>
        </div>
      </form>
    </section>
  );
}

/** Retry on a failed job. Its states come from the feed: an open request shows until attempt n + 1 starts or the reactor refuses it. */
export function RetryPanel({ job, view }: { job: string; view: JobView }) {
  if (view.stage !== "failed") return null;
  return view.retry ? <RetryUnderWay view={view} /> : <RetryForm key={view.attempt} job={job} view={view} />;
}

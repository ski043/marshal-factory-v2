"use client";

import { RotateCcwIcon } from "lucide-react";
import { useActionState } from "react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { retryPr } from "../../../../jobs/actions";
import { PR_FAILURE_HINTS } from "../../../../live/format";
import { type JobView, latestTurn, retriablePrTurn } from "../../../../live/timeline";

function RetryPr({ turn }: { turn: string }) {
  const [state, action, pending] = useActionState(retryPr, { error: null });
  return (
    <form action={action} className="flex flex-wrap items-center gap-2">
      <input type="hidden" name="turn" value={turn} />
      <Button type="submit" variant="outline" size="sm" disabled={pending} className="press">
        {pending ? <Spinner data-icon="inline-start" /> : <RotateCcwIcon data-icon="inline-start" />}
        Retry PR
      </Button>
      {state.error ? <span className="text-xs text-destructive">{state.error}</span> : null}
    </form>
  );
}

/** What the owner can do about the latest turn's PR: the failure's hint, and Retry PR when a retry can fix it. */
export function PrControls({ view }: { view: JobView }) {
  const pr = latestTurn(view)?.pr;
  if (pr?.phase === "dispatched" && pr.generation > 1) {
    return (
      <p className="flex items-center gap-2 text-sm text-muted-foreground" aria-live="polite">
        <Spinner className="size-3.5" />
        Retrying the PR
      </p>
    );
  }
  if (pr?.phase !== "failed") return null;
  const retriable = retriablePrTurn(view);
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2.5 text-sm sm:flex-row sm:items-center sm:justify-between">
      <p className="text-pretty">{PR_FAILURE_HINTS[pr.reason]}</p>
      {retriable ? <RetryPr key={retriable} turn={retriable} /> : null}
    </div>
  );
}

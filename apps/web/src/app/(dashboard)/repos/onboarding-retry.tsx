"use client";

import { RotateCcwIcon } from "lucide-react";
import { useActionState, useState } from "react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { type RetryJobState, retryJob } from "../../../jobs/actions";

/** The failed onboarding job's Retry job intent, as the job page records it. */
export function OnboardingRetry({ repo, job, attempt }: { repo: string; job: string; attempt: number }) {
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const [state, action, pending] = useActionState(async (previous: RetryJobState, form: FormData) => {
    const next = await retryJob(previous, form);
    if (next.kind === "recorded") setRequestId(crypto.randomUUID());
    return next;
  }, { kind: "idle" });
  const waiting = pending || state.kind === "recorded";
  return (
    <form action={action} className="flex flex-wrap items-center gap-2">
      <input type="hidden" name="job" value={job} />
      <input type="hidden" name="from" value={attempt} />
      <input type="hidden" name="requestId" value={requestId} />
      <Button type="submit" variant="outline" size="sm" disabled={waiting} aria-label={`Retry onboarding of ${repo}`}>
        {waiting ? <Spinner data-icon="inline-start" /> : <RotateCcwIcon data-icon="inline-start" />}
        Retry
      </Button>
      {state.kind === "error" ? (
        <p className="text-xs text-destructive" aria-live="polite">
          {state.message}
        </p>
      ) : state.kind === "recorded" ? (
        <p className="text-xs text-muted-foreground" aria-live="polite">
          Attempt {attempt + 1} starts from main.
        </p>
      ) : null}
    </form>
  );
}

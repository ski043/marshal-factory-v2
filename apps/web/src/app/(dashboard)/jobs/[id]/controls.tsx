"use client";

import { ANSWER_TEXT_MAX, answerText } from "@factory/core";
import { PR_FAILURE_HINTS } from "@factory/events";
import { MessageCircleQuestionIcon, RotateCcwIcon, SendIcon } from "lucide-react";
import { useActionState, useState } from "react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { type AnswerState, answerQuestion, retryPr } from "../../../../jobs/actions";
import { type GivenAnswer, type JobView, latestTurn, type OpenQuestion, retriablePrTurn } from "../../../../live/timeline";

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

export function PrControls({ view }: { view: JobView }) {
  const pr = latestTurn(view)?.pr;
  if (pr?.result?.kind !== "failed") return null;
  const retriable = retriablePrTurn(view);
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2.5 text-sm sm:flex-row sm:items-center sm:justify-between">
      {pr.retrying ? (
        <p className="flex items-center gap-2 text-muted-foreground" aria-live="polite">
          <Spinner className="size-3.5" />
          Retrying the PR
        </p>
      ) : (
        <p className="text-pretty">{PR_FAILURE_HINTS[pr.result.reason]}</p>
      )}
      {retriable ? <RetryPr key={retriable} turn={retriable} /> : null}
    </div>
  );
}

function AnswerStatus({ question, state, recorded }: { question: OpenQuestion; state: AnswerState; recorded: GivenAnswer | undefined }) {
  if (recorded) {
    return (
      <p className="flex items-center gap-2 text-muted-foreground" aria-live="polite">
        <Spinner className="size-3.5 shrink-0" />
        <span className="min-w-0 break-words">
          {recorded.by} answered: {answerText(question, recorded)}. Starting the answer turn.
        </span>
      </p>
    );
  }
  switch (state.kind) {
    case "already_answered":
      return <p className="text-muted-foreground" aria-live="polite">Already answered by {state.answer.by}: {answerText(question, state.answer)}</p>;
    case "closed":
      return <p className="text-destructive" aria-live="polite">This question is closed. The job moved on, so no turn was started.</p>;
    case "error":
      return <p className="text-destructive" aria-live="polite">{state.message}</p>;
    case "idle":
    case "recorded":
      return null;
  }
}

export function QuestionCard({ job, question, answered }: { job: string; question: OpenQuestion; answered: GivenAnswer | undefined }) {
  const [requestId] = useState(() => crypto.randomUUID());
  const [state, action, pending] = useActionState(answerQuestion, { kind: "idle" });
  const done = answered !== undefined || state.kind === "recorded" || state.kind === "already_answered" || state.kind === "closed";
  const locked = pending || done;
  return (
    <section aria-label="Question" className="flex flex-col gap-3 rounded-lg border border-warning/40 bg-warning/5 px-3 py-3 text-sm">
      <p className="flex gap-2 font-medium text-pretty">
        <MessageCircleQuestionIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />
        <span className="min-w-0 break-words whitespace-pre-wrap">{question.text}</span>
      </p>
      <form action={action} className="flex flex-col gap-3">
        <input type="hidden" name="job" value={job} />
        <input type="hidden" name="question" value={question.id} />
        <input type="hidden" name="requestId" value={requestId} />
        {question.options.length > 0 ? (
          <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
            {question.options.map((option, i) => (
              <Button key={i} type="submit" name="option" value={i} variant="outline" disabled={locked} className="press h-auto min-h-8 justify-start py-1.5 text-left whitespace-normal">
                {option}
              </Button>
            ))}
          </div>
        ) : null}
        <Textarea
          name="text"
          rows={2}
          maxLength={ANSWER_TEXT_MAX}
          disabled={locked}
          aria-label={question.options.length > 0 ? "A note with the option, or an answer of your own" : "Your answer"}
          placeholder={question.options.length > 0 ? "Add a note, or answer in your own words" : "Tell the agent how to proceed"}
        />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <AnswerStatus question={question} state={state} recorded={answered} />
          <Button type="submit" size="sm" disabled={locked} className="press ms-auto">
            {pending ? <Spinner data-icon="inline-start" /> : <SendIcon data-icon="inline-start" />}
            Send answer
          </Button>
        </div>
      </form>
    </section>
  );
}

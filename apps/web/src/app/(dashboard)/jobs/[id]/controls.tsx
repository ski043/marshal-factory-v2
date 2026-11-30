"use client";

import { ANSWER_TEXT_MAX, answerText, type CardQuestion, jobActions, MESSAGE_TEXT_MAX, type No, watchUntil } from "@factory/core";
import { PR_FAILURE_HINTS } from "@factory/events";
import { CircleDotIcon, GitMergeIcon, MessageCircleQuestionIcon, RotateCcwIcon, SendIcon, SquareIcon, Undo2Icon } from "lucide-react";
import { useActionState, useState } from "react";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Who } from "@/components/activity/actor-names";
import { Reason } from "@/components/job/reason";
import { useMe } from "@/components/me";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { type AnswerState, answerQuestion, approveMerge, type ControlFormState, controlJob, type MergeFormState, type RevertFormState, retryPr, retryRevert } from "../../../../jobs/actions";
import { actsOf, canInterrupt, type GivenAnswer, isStopping, type JobView, latestTurn, type MessageRoute, messageRoute, retriablePrTurn } from "../../../../live/timeline";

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
  const offer = jobActions(actsOf(view), useMe()).retryPr;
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
      {retriable ? offer === true ? <RetryPr key={retriable} turn={retriable} /> : <Reason no={offer} className="sm:max-w-64 sm:text-right" /> : null}
    </div>
  );
}

function AnswerStatus({ question, state, recorded }: { question: CardQuestion; state: AnswerState; recorded: GivenAnswer | undefined }) {
  if (recorded) {
    return (
      <p className="flex items-center gap-2 text-muted-foreground" aria-live="polite">
        <Spinner className="size-3.5 shrink-0" />
        <span className="min-w-0 break-words">
          <Who actor={recorded.by} className="" /> answered: {answerText(question, recorded)}. Starting the answer turn.
        </span>
      </p>
    );
  }
  switch (state.kind) {
    case "already_answered":
      return <p className="text-muted-foreground" aria-live="polite">Already answered by <Who actor={state.answer.by} className="" />: {answerText(question, state.answer)}</p>;
    case "closed":
      return <p className="text-destructive" aria-live="polite">This question is closed. The job moved on, so no turn was started.</p>;
    case "error":
      return <p className="text-destructive" aria-live="polite">{state.message}</p>;
    case "idle":
    case "recorded":
      return null;
  }
}

/** `blocked` is the answer's refusal while another person holds the job: the card shows the question, disabled, with the reason. */
export function QuestionCard({ job, question, answered, blocked = null }: { job: string; question: CardQuestion; answered: GivenAnswer | undefined; blocked?: No | null }) {
  const [requestId] = useState(() => crypto.randomUUID());
  const [state, action, pending] = useActionState(answerQuestion, { kind: "idle" });
  const done = answered !== undefined || state.kind === "recorded" || state.kind === "already_answered" || state.kind === "closed";
  const locked = pending || done || blocked !== null;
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
          {blocked && !answered ? <Reason no={blocked} /> : <AnswerStatus question={question} state={state} recorded={answered} />}
          <Button type="submit" size="sm" disabled={locked} className="press ms-auto">
            {pending ? <Spinner data-icon="inline-start" /> : <SendIcon data-icon="inline-start" />}
            Send answer
          </Button>
        </div>
      </form>
    </section>
  );
}

const ROUTE_TEXT: Record<MessageRoute, { label: string; hint: string; button: string }> = {
  steer: { label: "Steer the agent", hint: "The agent gets this in its current turn.", button: "Steer" },
  continue: { label: "Continue with a message", hint: "Starts a new turn in the same session.", button: "Continue" },
  send_back: { label: "Send back to the agent", hint: "Moves the job back to Implementing with your message.", button: "Send back" },
};

function ControlError({ state }: { state: ControlFormState }) {
  return state.kind === "error" ? (
    <p className="text-xs text-destructive" aria-live="polite">
      {state.message}
    </p>
  ) : null;
}

function MessageBox({ job, route, blocked }: { job: string; route: MessageRoute; blocked: No | null }) {
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const [text, setText] = useState("");
  const [state, action, pending] = useActionState(async (previous: ControlFormState, form: FormData) => {
    const next = await controlJob(previous, form);
    if (next.kind === "recorded") {
      setText("");
      setRequestId(crypto.randomUUID());
    }
    return next;
  }, { kind: "idle" });
  const { label, hint, button } = ROUTE_TEXT[route];
  return (
    <form action={action} className="flex flex-col gap-2" aria-label={label}>
      <input type="hidden" name="job" value={job} />
      <input type="hidden" name="action" value="message" />
      <input type="hidden" name="requestId" value={requestId} />
      <label htmlFor="control-message" className="flex flex-wrap items-baseline justify-between gap-x-2 text-sm font-medium">
        {label}
        <span className="text-xs font-normal text-muted-foreground">{hint}</span>
      </label>
      <Textarea id="control-message" name="text" rows={2} maxLength={MESSAGE_TEXT_MAX} value={text} onChange={(e) => setText(e.target.value)} disabled={pending || blocked !== null} placeholder="Tell the agent what to do" />
      <div className="flex flex-wrap items-center justify-between gap-2">
        {blocked ? <Reason no={blocked} /> : <ControlError state={state} />}
        <Button type="submit" size="sm" disabled={pending || blocked !== null || text.trim() === ""} className="press ms-auto">
          {pending ? <Spinner data-icon="inline-start" /> : <SendIcon data-icon="inline-start" />}
          {button}
        </Button>
      </div>
    </form>
  );
}

function useControl(job: string, action: "interrupt" | "stop") {
  const [requestId] = useState(() => crypto.randomUUID());
  const [state, formAction, pending] = useActionState(controlJob, { kind: "idle" });
  const fields = (
    <>
      <input type="hidden" name="job" value={job} />
      <input type="hidden" name="action" value={action} />
      <input type="hidden" name="requestId" value={requestId} />
    </>
  );
  return { state, formAction, pending, fields };
}

function InterruptButton({ job, blocked }: { job: string; blocked: No | null }) {
  const { state, formAction, pending, fields } = useControl(job, "interrupt");
  return (
    <form action={formAction} className="flex flex-col items-end gap-1">
      {fields}
      <Button type="submit" variant="outline" size="sm" disabled={pending || blocked !== null} className="press">
        {pending ? <Spinner data-icon="inline-start" /> : <CircleDotIcon data-icon="inline-start" />}
        Interrupt
      </Button>
      {blocked ? <Reason no={blocked} className="max-w-56 text-right" /> : <ControlError state={state} />}
    </form>
  );
}

export function StopButton({ job }: { job: string }) {
  const { state, formAction, pending, fields } = useControl(job, "stop");
  return (
    <div className="flex flex-col items-end gap-1">
      <AlertDialog>
        <AlertDialogTrigger render={<Button variant="destructive" size="sm" disabled={pending} className="press" />}>
          {pending ? <Spinner data-icon="inline-start" /> : <SquareIcon data-icon="inline-start" />}
          Stop job
        </AlertDialogTrigger>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Stop this job?</AlertDialogTitle>
            <AlertDialogDescription>Ends the job and frees its slot. The PR stays open.</AlertDialogDescription>
          </AlertDialogHeader>
          <form action={formAction}>
            {fields}
            <AlertDialogFooter>
              <AlertDialogCancel>Keep running</AlertDialogCancel>
              <Button type="submit" variant="destructive" disabled={pending} className="press">
                Stop job
              </Button>
            </AlertDialogFooter>
          </form>
        </AlertDialogContent>
      </AlertDialog>
      <ControlError state={state} />
    </div>
  );
}

/** A control the job offers shows; one another person's hold refuses shows disabled with that reason; any other refusal hides it. */
function heldOr(offer: true | No, shown: boolean): No | null | "hidden" {
  if (!shown) return "hidden";
  if (offer === true) return null;
  return offer.no === "held_by" ? offer : "hidden";
}

/** The message box, Interrupt and Stop. Their states come from the facts in the view, never from an action's return value. */
export function JobControls({ job, view }: { job: string; view: JobView }) {
  const can = jobActions(actsOf(view), useMe());
  if (isStopping(view)) {
    return (
      <p className="flex items-center gap-2 rounded-lg border px-3 py-2.5 text-sm text-muted-foreground" aria-live="polite">
        <Spinner className="size-3.5" />
        Stopping. The turn ends, then the job fails and its sandbox is released.
      </p>
    );
  }
  const route = messageRoute(view);
  const steer = heldOr(can.steer, route !== null);
  const interrupt = heldOr(can.interrupt, canInterrupt(view));
  const stoppable = can.stop === true;
  if ((!route || steer === "hidden") && !stoppable) return null;
  return (
    <section aria-label="Controls" className="flex flex-col gap-3 rounded-lg border px-3 py-3">
      {route && steer !== "hidden" ? <MessageBox job={job} route={route} blocked={steer} /> : null}
      <div className="flex flex-wrap items-start justify-end gap-2">
        {interrupt !== "hidden" ? <InterruptButton key={latestTurn(view)?.id} job={job} blocked={interrupt} /> : null}
        {stoppable ? <StopButton job={job} /> : null}
      </div>
    </section>
  );
}

export function MergeButton({ job, headSha }: { job: string; headSha: string }) {
  const [requestId] = useState(() => crypto.randomUUID());
  const [state, action, pending] = useActionState<MergeFormState, FormData>(approveMerge, { kind: "idle" });
  return (
    <form action={action} className="flex flex-col items-end gap-1">
      <input type="hidden" name="job" value={job} />
      <input type="hidden" name="headSha" value={headSha} />
      <input type="hidden" name="requestId" value={requestId} />
      <Button type="submit" size="sm" disabled={pending || state.kind === "recorded"} className="press">
        {pending || state.kind === "recorded" ? <Spinner data-icon="inline-start" /> : <GitMergeIcon data-icon="inline-start" />}
        Merge
      </Button>
      {state.kind === "error" ? (
        <p className="text-xs text-destructive" aria-live="polite">
          {state.message}
        </p>
      ) : null}
    </form>
  );
}

const OUTCOME_TITLE = { merge: "Merging", would_merge: "Would merge", pending: "Waiting", handover: "Handed over" } as const;

export function RetryRevertButton({ job }: { job: string }) {
  const [requestId] = useState(() => crypto.randomUUID());
  const [state, action, pending] = useActionState<RevertFormState, FormData>(retryRevert, { kind: "idle" });
  return (
    <form action={action} className="flex flex-col items-end gap-1">
      <input type="hidden" name="job" value={job} />
      <input type="hidden" name="requestId" value={requestId} />
      <Button type="submit" size="sm" variant="destructive" disabled={pending || state.kind === "recorded"} className="press">
        {pending || state.kind === "recorded" ? <Spinner data-icon="inline-start" /> : <Undo2Icon data-icon="inline-start" />}
        Retry revert
      </Button>
      {state.kind === "error" ? (
        <p className="text-xs text-destructive" aria-live="polite">
          {state.message}
        </p>
      ) : null}
    </form>
  );
}

const WATCH_TITLE = {
  watching: "Watching main",
  window_passed: "The watch window ended",
  reverting: "Reverting",
  retrying: "Retrying the revert",
  green: "Main stayed green",
  expired: "The watch ended",
  red_preexisting: "Main was already red",
  reverted: "Reverted",
  revert_failed: "Main is red; the revert failed",
} as const;

function WatchPanel({ job, view }: { job: string; view: JobView }) {
  const can = jobActions(actsOf(view), useMe());
  const watch = view.merge.watch;
  if (view.stage !== "merged" || !watch) return null;
  const failed = watch.state === "revert_failed";
  const passed = watch.state === null && Date.now() >= watchUntil(watch).getTime();
  const title = passed ? "window_passed" : (watch.state ?? "watching");
  const detail = watch.state === null ? (passed ? null : "The factory reads main's checks at the merge for 60 minutes, and reverts the merge if it turned main red.") : watch.detail;
  const busy = (watch.state === null && !passed) || watch.state === "reverting" || watch.state === "retrying";
  return (
    <section aria-label="Watch" className={`flex flex-col gap-1 rounded-lg border px-3 py-2.5 text-sm ${failed ? "border-destructive/40 bg-destructive/5" : ""}`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <p className={`flex items-center gap-1.5 font-medium ${failed ? "text-destructive" : ""}`}>
          {busy ? <Spinner className="size-3.5" /> : null}
          {WATCH_TITLE[title]}
          {watch.state === "reverted" && watch.revertNumber ? <span className="font-normal text-muted-foreground">#{watch.revertNumber}</span> : null}
        </p>
        {can.retryRevert === true ? <RetryRevertButton job={job} /> : null}
      </div>
      {detail ? <p className="break-words text-pretty text-muted-foreground">{detail}</p> : null}
      {failed && watch.retried ? <p className="text-pretty text-xs text-destructive">The retry failed too. Restore main by hand.</p> : null}
    </section>
  );
}

export function MergePanel({ job, view }: { job: string; view: JobView }) {
  const merge = jobActions(actsOf(view), useMe()).merge;
  if (view.stage === "merged") return <WatchPanel job={job} view={view} />;
  const { decision, merging, prState } = view.merge;
  if (view.stage !== "pr" || prState !== "open" || !decision) return null;
  const offer = "no" in merge ? null : merge;
  const handover = decision.outcome === "handover";
  return (
    <section aria-label="Merge" className={`flex flex-col gap-2 rounded-lg border px-3 py-2.5 text-sm ${handover ? "border-warning/40 bg-warning/5" : ""}`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-1">
          <p className="font-medium">
            {merging ? "Merging" : OUTCOME_TITLE[decision.outcome]} <span className="font-mono text-xs font-normal text-muted-foreground">{decision.headSha.slice(0, 7)}</span>
          </p>
          {decision.outcome === "would_merge" && !merging ? <p className="text-pretty text-muted-foreground">Nothing blocks this merge. Autonomy is trial, so the factory waits for you.</p> : null}
        </div>
        {offer ? <MergeButton key={`${offer.headSha}:${merging ?? ""}`} job={job} headSha={offer.headSha} /> : "no" in merge && merge.no === "held_by" ? <Reason no={merge} className="max-w-64 text-right" /> : null}
      </div>
      {decision.blockers.length > 0 ? <ReasonList title="Blocks any merge" items={decision.blockers} tone="text-destructive" /> : null}
      {decision.reasons.length > 0 ? <ReasonList title={offer ? "Your Merge overrules" : "The factory does not merge on its own"} items={decision.reasons} tone="text-warning" /> : null}
    </section>
  );
}

function ReasonList({ title, items, tone }: { title: string; items: string[]; tone: string }) {
  return (
    <div className="flex flex-col gap-0.5">
      <p className="text-xs font-medium text-muted-foreground">{title}</p>
      <ul className={`flex flex-col gap-0.5 text-xs ${tone}`}>
        {items.map((item) => (
          <li key={item} className="break-words text-pretty">
            {item}
          </li>
        ))}
      </ul>
    </div>
  );
}

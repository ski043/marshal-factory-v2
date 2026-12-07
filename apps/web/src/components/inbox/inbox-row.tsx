"use client";

import { type BoardCard, dismissibleItemOf, FAILURE_CAUSES, type FailureCause, INBOX_ACTIONS, type InboxItem, type InboxKind, type JobActions, jobActions, MESSAGE_TEXT_MAX, NOTE_MAX } from "@factory/core";
import { PR_FAILURE_HINTS, StoredPrFailure } from "@factory/events";
import { CircleAlertIcon, EyeOffIcon, GitPullRequestIcon, HandIcon, type LucideIcon, MessageCircleQuestionIcon, PauseIcon, RotateCcwIcon, SendIcon, TriangleAlertIcon } from "lucide-react";
import Link from "next/link";
import { useActionState, useId, useState } from "react";
import { MergeButton, QuestionCard, RetryRevertButton, StopButton } from "@/app/(dashboard)/jobs/[id]/controls";
import { Who } from "@/components/activity/actor-names";
import { HandBackButton } from "@/components/job/driver-bar";
import { LocalTime } from "@/components/local-time";
import { useMe } from "@/components/me";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { type ControlFormState, controlJob, type DismissState, dismissItem, type RetryJobState, retryJob } from "../../jobs/actions";
import { jobPath } from "../../jobs/paths";
import { NO_TEXT } from "../../jobs/refusals";
import { FAILURE_TEXT, formatElapsed, outcomeText } from "../../live/format";

const KIND: Record<InboxKind, { label: string; icon: LucideIcon; tone: string }> = {
  question: { label: "Question", icon: MessageCircleQuestionIcon, tone: "text-warning" },
  review: { label: "Review", icon: GitPullRequestIcon, tone: "text-foreground" },
  failed: { label: "Failed", icon: CircleAlertIcon, tone: "text-destructive" },
  revert_failed: { label: "Revert failed", icon: TriangleAlertIcon, tone: "text-destructive" },
  idle: { label: "Interrupted", icon: PauseIcon, tone: "text-muted-foreground" },
  held_idle: { label: "Held and idle", icon: HandIcon, tone: "text-warning" },
};

const isFailureCause = (cause: string | null): cause is FailureCause => (FAILURE_CAUSES as readonly string[]).includes(cause ?? "");

function failedDetail(card: BoardCard): string {
  if (card.attention?.kind === "failed") {
    const { setup } = card.attention;
    if (setup) return `The repository's setup failed: ${setup.step}${setup.exitCode === null ? "" : ` (exit ${setup.exitCode})`}. The job page has the details.`;
    const text = outcomeText(card.attention.outcome, card.repo);
    return `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
  }
  if (card.attention?.kind === "closed") return "The PR was closed on GitHub.";
  return isFailureCause(card.stageCause) ? `${FAILURE_TEXT[card.stageCause]}.` : "The job failed.";
}

function Detail({ item }: { item: InboxItem }) {
  const me = useMe();
  const { card } = item;
  const attention = card.attention;
  if (item.kind === "held_idle" && attention?.kind === "taken_over") {
    return (
      <p className="text-pretty text-muted-foreground">
        Taken over by {attention.by === me.actor ? "you" : <Who actor={attention.by} />}, idle since <LocalTime iso={attention.activeAt.toISOString()} className="tabular-nums" />. The factory starts nothing on its own until the job is handed back.
      </p>
    );
  }
  if (item.kind === "failed") return <p className="text-pretty text-muted-foreground">{failedDetail(card)}</p>;
  if (attention?.kind === "pr_failed") {
    const reason = StoredPrFailure.safeParse(attention.reason);
    return (
      <p className="text-pretty text-muted-foreground">
        {reason.success ? PR_FAILURE_HINTS[reason.data] : "The PR could not be opened."}{" "}
        <Link href={jobPath(card.id)} className="font-medium text-foreground underline-offset-4 hover:underline">
          Retry the PR on the job page
        </Link>
      </p>
    );
  }
  if (attention?.kind === "handover") return <p className="text-pretty text-warning">{attention.reason}</p>;
  if (attention?.kind === "would_merge") return <p className="text-pretty text-muted-foreground">Nothing blocks this merge. Autonomy is trial, so the factory waits for you.</p>;
  if (attention?.kind === "revert_failed") return <p className="break-words text-pretty text-destructive">Main is red, and the revert failed: {attention.reason}</p>;
  if (attention?.kind === "interrupted") return <p className="text-pretty text-muted-foreground">The turn was interrupted and nobody moved the job on. Send a message to continue.</p>;
  return null;
}

function Dismiss({ item, offer }: { item: InboxItem; offer: JobActions["dismiss"] }) {
  const [requestId] = useState(() => crypto.randomUUID());
  const [state, action, pending] = useActionState<DismissState, FormData>(dismissItem, { kind: "idle" });
  if (typeof offer !== "string") return null;
  const waiting = pending || state.kind === "recorded";
  return (
    <form action={action} className="flex flex-col items-end gap-1">
      <input type="hidden" name="job" value={item.card.id} />
      <input type="hidden" name="item" value={offer} />
      <input type="hidden" name="requestId" value={requestId} />
      <Button type="submit" variant="ghost" size="sm" disabled={waiting} className="press text-muted-foreground">
        {waiting ? <Spinner data-icon="inline-start" /> : <EyeOffIcon data-icon="inline-start" />}
        Dismiss
      </Button>
      {state.kind === "error" ? (
        <p className="text-xs text-destructive" aria-live="polite">
          {state.message}
        </p>
      ) : null}
    </form>
  );
}

function Message({ job, offer, label, placeholder, button }: { job: string; offer: JobActions["steer"]; label: string; placeholder: string; button: string }) {
  const id = useId();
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
  const allowed = offer === true;
  return (
    <form action={action} className="flex flex-col gap-2" aria-label={label}>
      <input type="hidden" name="job" value={job} />
      <input type="hidden" name="action" value="message" />
      <input type="hidden" name="requestId" value={requestId} />
      <label htmlFor={id} className="text-xs font-medium text-muted-foreground">
        {label}
      </label>
      <Textarea id={id} name="text" rows={1} maxLength={MESSAGE_TEXT_MAX} value={text} onChange={(e) => setText(e.target.value)} disabled={!allowed || pending} placeholder={placeholder} />
      <div className="flex flex-wrap items-center justify-between gap-2">
        {offer !== true ? (
          <p className="text-xs text-muted-foreground">{NO_TEXT[offer.no]}</p>
        ) : state.kind === "error" ? (
          <p className="text-xs text-destructive" aria-live="polite">
            {state.message}
          </p>
        ) : state.kind === "recorded" ? (
          <p className="text-xs text-muted-foreground" aria-live="polite">
            Sent. The agent picks it up in its next turn.
          </p>
        ) : null}
        <Button type="submit" size="sm" variant="outline" disabled={!allowed || pending || text.trim() === ""} className="press ms-auto">
          {pending ? <Spinner data-icon="inline-start" /> : <SendIcon data-icon="inline-start" />}
          {button}
        </Button>
      </div>
    </form>
  );
}

function Retry({ card, offer }: { card: BoardCard; offer: JobActions["retryJob"] }) {
  const id = useId();
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const [state, action, pending] = useActionState(async (previous: RetryJobState, form: FormData) => {
    const next = await retryJob(previous, form);
    if (next.kind === "recorded") setRequestId(crypto.randomUUID());
    return next;
  }, { kind: "idle" });
  if (card.acts.retryOpen) {
    return (
      <p className="flex items-center gap-2 text-muted-foreground" aria-live="polite">
        <Spinner className="size-3.5" />
        Starting attempt {card.attempt + 1}
      </p>
    );
  }
  const waiting = pending || state.kind === "recorded";
  return (
    <form action={action} className="flex flex-col gap-2" aria-label="Retry job">
      <input type="hidden" name="job" value={card.id} />
      <input type="hidden" name="from" value={card.attempt} />
      <input type="hidden" name="requestId" value={requestId} />
      <label htmlFor={id} className="text-xs font-medium text-muted-foreground">
        Attempt {card.attempt + 1} starts from main on a fresh branch{card.pr ? `, and PR #${card.pr.number} is closed as superseded` : ""}.
      </label>
      <Textarea id={id} name="note" rows={1} maxLength={NOTE_MAX} disabled={offer !== true || waiting} placeholder={`What should attempt ${card.attempt + 1} do differently? (optional)`} />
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
  );
}

function Merge({ card, offer }: { card: BoardCard; offer: JobActions["merge"] }) {
  if ("no" in offer) return offer.no === "not_offered" ? null : <p className="text-xs text-muted-foreground">Merge: {NO_TEXT[offer.no]}</p>;
  return <MergeButton key={offer.headSha} job={card.id} headSha={offer.headSha} />;
}

export function InboxRow({ item, now, at }: { item: InboxItem; now: number | null; at: Date }) {
  const { card } = item;
  const can = jobActions({ ...card.acts, dismissible: dismissibleItemOf(card, at) }, useMe());
  const actions = INBOX_ACTIONS[item.kind];
  const { label, icon: Icon, tone } = KIND[item.kind];
  const question = card.attention?.kind === "question" ? card.attention : null;
  return (
    <li data-item={item.key} data-kind={item.kind} className="flex flex-col gap-3 rounded-lg border bg-card p-3 text-sm shadow-xs">
      <div className="flex items-start gap-3">
        <span aria-hidden className={cn("mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md bg-muted", tone)}>
          <Icon className="size-3.5" />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <p className="flex flex-wrap items-baseline gap-x-2">
            <span className={cn("text-xs font-medium", tone)}>{label}</span>
            <Link href={jobPath(card.id)} className="min-w-0 font-medium leading-snug text-pretty underline-offset-4 hover:underline">
              {card.title}
            </Link>
          </p>
          <p className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
            <span className="truncate font-mono">{card.repo}</span>
            <span className="font-mono">{card.key}</span>
            {card.attempt > 1 ? <span className="rounded-sm bg-muted px-1.5 py-px font-medium text-foreground">Attempt {card.attempt}</span> : null}
            {card.pr ? (
              <a href={card.pr.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-0.5 font-medium text-foreground underline-offset-2 hover:underline">
                <GitPullRequestIcon className="size-3" aria-hidden />#{card.pr.number}
              </a>
            ) : null}
            <span className="tabular-nums" title="Waiting this long">
              {now === null ? "" : formatElapsed(now - item.since.getTime())}
            </span>
          </p>
        </div>
        {actions.includes("dismiss") ? <Dismiss item={item} offer={can.dismiss} /> : null}
      </div>
      <Detail item={item} />
      {question ? <QuestionCard job={card.id} question={question} answered={undefined} /> : null}
      {actions.includes("approve_merge") || actions.includes("retry_revert") || actions.includes("hand_back") ? (
        <div className="flex flex-wrap items-start justify-end gap-2">
          {actions.includes("approve_merge") ? <Merge card={card} offer={can.merge} /> : null}
          {actions.includes("retry_revert") && can.retryRevert === true ? <RetryRevertButton job={card.id} /> : null}
          {actions.includes("hand_back") && card.driver && (can.handBack === true || can.handBack === "force") ? <HandBackButton job={card.id} acts={card.acts} holder={card.driver.by} forced={can.handBack === "force"} /> : null}
        </div>
      ) : null}
      {actions.includes("request_changes") ? <Message job={card.id} offer={can.steer} label="Request changes" placeholder="Tell the agent what to change in the PR" button="Request changes" /> : null}
      {actions.includes("steer") ? <Message job={card.id} offer={can.steer} label="Send a message" placeholder="Tell the agent how to continue" button="Send" /> : null}
      {actions.includes("stop") && can.stop === true ? (
        <div className="flex justify-end">
          <StopButton job={card.id} />
        </div>
      ) : null}
      {actions.includes("retry_job") ? <Retry card={card} offer={can.retryJob} /> : null}
    </li>
  );
}


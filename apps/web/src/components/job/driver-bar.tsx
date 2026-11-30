"use client";

import { type ActionState, jobActions, type JobActions, MESSAGE_TEXT_MAX } from "@factory/core";
import { HandIcon, TerminalIcon, UndoDotIcon } from "lucide-react";
import { useActionState, useState } from "react";
import { Who } from "@/components/activity/actor-names";
import { LocalTime } from "@/components/local-time";
import { useMe } from "@/components/me";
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
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { type DriverFormState, handBack, takeOver } from "../../jobs/actions";
import { actsOf, type DriverView, driverOfView, type JobView } from "../../live/timeline";
import { Reason } from "./reason";

const commands = (n: number) => (n === 1 ? "1 command" : `${n} commands`);

/** What a hand back does with the driver's command edits (contract §3.4). Null when there are none. */
export function commandsNotice(acts: Pick<ActionState, "stage" | "commandsSinceTurn" | "commandsUnpushed">): string | null {
  if (acts.commandsSinceTurn > 0) {
    return acts.stage === "waiting"
      ? `You ran ${commands(acts.commandsSinceTurn)}. The answer to the open question starts the turn that pushes them.`
      : `You ran ${commands(acts.commandsSinceTurn)}. Handing back starts a turn that pushes your changes.`;
  }
  if (acts.commandsUnpushed > 0) return `The changes of ${commands(acts.commandsUnpushed)} are not pushed yet. The turn under way pushes them, and the factory merges nothing on its own until it has.`;
  return null;
}

function CommandsNotice({ text }: { text: string }) {
  return (
    <p className="flex gap-2 text-pretty text-muted-foreground">
      <TerminalIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
      <span>{text}</span>
    </p>
  );
}

function useDriverForm(action: typeof takeOver) {
  const [requestId] = useState(() => crypto.randomUUID());
  const [state, formAction, pending] = useActionState<DriverFormState, FormData>(action, { kind: "idle" });
  // A recorded request waits for the feed: the bar is keyed on the hold, so the driver.changed row remounts it.
  return { requestId, state, formAction, waiting: pending || state.kind === "recorded" };
}

function FormError({ state }: { state: DriverFormState }) {
  return state.kind === "error" ? (
    <p className="text-xs text-destructive" aria-live="polite">
      {state.message}
    </p>
  ) : null;
}

function TakeOverButton({ job, offer, holder }: { job: string; offer: JobActions["takeOver"]; holder: DriverView | null }) {
  const { requestId, state, formAction, waiting } = useDriverForm(takeOver);
  const fields = (
    <>
      <input type="hidden" name="job" value={job} />
      <input type="hidden" name="force" value={offer === "force" ? "true" : "false"} />
      <input type="hidden" name="requestId" value={requestId} />
    </>
  );
  const icon = waiting ? <Spinner data-icon="inline-start" /> : <HandIcon data-icon="inline-start" />;
  if (offer === "force" && holder) {
    return (
      <div className="flex flex-col items-end gap-1">
        <AlertDialog>
          <AlertDialogTrigger render={<Button variant="outline" size="sm" disabled={waiting} className="press" />}>
            {icon}
            Take over
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                Take the job from <Who actor={holder.by} className="" />?
              </AlertDialogTitle>
              <AlertDialogDescription>
                <Who actor={holder.by} className="" /> holds this job. You become its driver, and they can no longer steer it, answer it or merge it.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <form action={formAction}>
              {fields}
              <AlertDialogFooter>
                <AlertDialogCancel>Keep their hold</AlertDialogCancel>
                <Button type="submit" disabled={waiting} className="press">
                  Take over
                </Button>
              </AlertDialogFooter>
            </form>
          </AlertDialogContent>
        </AlertDialog>
        <FormError state={state} />
      </div>
    );
  }
  return (
    <form action={formAction} className="flex flex-col items-end gap-1">
      {fields}
      <Button type="submit" variant="outline" size="sm" disabled={offer !== true || waiting} className="press">
        {icon}
        Take over
      </Button>
      <FormError state={state} />
    </form>
  );
}

/** Hand back, with its note dialog. `holder` is the driver whose hold an owner's forced hand back ends. */
export function HandBackButton({ job, acts, holder, forced }: { job: string; acts: ActionState; holder: string; forced: boolean }) {
  const { requestId, state, formAction, waiting } = useDriverForm(handBack);
  const atQuestion = acts.stage === "waiting";
  const notice = commandsNotice(acts);
  return (
    <div className="flex flex-col items-end gap-1">
      <AlertDialog>
        <AlertDialogTrigger render={<Button size="sm" disabled={waiting} className="press" />}>
          {waiting ? <Spinner data-icon="inline-start" /> : <UndoDotIcon data-icon="inline-start" />}
          Hand back
        </AlertDialogTrigger>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{forced ? <>Hand back <Who actor={holder} className="" />&rsquo;s hold?</> : "Hand the job back to the factory?"}</AlertDialogTitle>
            <AlertDialogDescription>The factory picks the job up from its current stage. A red head gets its fix round, and an allowed merge runs.</AlertDialogDescription>
          </AlertDialogHeader>
          <form action={formAction} className="flex flex-col gap-4">
            <input type="hidden" name="job" value={job} />
            <input type="hidden" name="requestId" value={requestId} />
            {atQuestion ? (
              <p className="text-sm text-pretty">The open question still needs an answer. Its answer starts the factory&rsquo;s next turn, so a hand back here takes no note.</p>
            ) : (
              <div className="flex flex-col gap-1.5">
                <label htmlFor="hand-back-note" className="flex flex-wrap items-baseline justify-between gap-x-2 text-sm font-medium">
                  Note for the agent
                  <span className="text-xs font-normal text-muted-foreground">Optional. A note starts a turn with it.</span>
                </label>
                <Textarea id="hand-back-note" name="note" rows={3} maxLength={MESSAGE_TEXT_MAX} placeholder="What should the agent do next?" />
              </div>
            )}
            {notice ? (
              <div className="text-sm">
                <CommandsNotice text={notice} />
              </div>
            ) : null}
            <AlertDialogFooter>
              <AlertDialogCancel>Keep driving</AlertDialogCancel>
              <Button type="submit" disabled={waiting} className="press">
                Hand back
              </Button>
            </AlertDialogFooter>
          </form>
        </AlertDialogContent>
      </AlertDialog>
      <FormError state={state} />
    </div>
  );
}

/** Take over and hand back (contract call site 2). Every control here shows what jobActions answers. */
export function DriverBar({ job, view }: { job: string; view: JobView }) {
  const me = useMe();
  const acts = actsOf(view);
  const can = jobActions(acts, me);
  const holder = driverOfView(view);
  const key = holder ? `${holder.by}:${holder.since}` : "free";
  if (!holder) {
    if (can.takeOver !== true && can.takeOver !== "force" && can.takeOver.no === "terminal") return null;
    return (
      <section key={key} aria-label="Driver" className="flex flex-col gap-2 rounded-lg border px-3 py-2.5 text-sm sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 flex-col gap-0.5">
          <p className="font-medium">Drive this job yourself</p>
          {can.takeOver === true || can.takeOver === "force" ? (
            <p className="text-xs text-pretty text-muted-foreground">Taking over stops the factory from starting turns or merges on its own. Turns already running finish.</p>
          ) : (
            <Reason no={can.takeOver} />
          )}
        </div>
        <TakeOverButton job={job} offer={can.takeOver} holder={null} />
      </section>
    );
  }
  const mine = holder.by === me.actor;
  const notice = mine ? commandsNotice(acts) : null;
  const handing = can.handBack === true || can.handBack === "force";
  return (
    <section
      key={key}
      aria-label="Driver"
      data-driver={mine ? "me" : "other"}
      className={cn("flex flex-col gap-2 rounded-lg border px-3 py-2.5 text-sm", mine ? "border-foreground/25 bg-muted/60" : "border-warning/40 bg-warning/5")}
    >
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex min-w-0 gap-2">
          <HandIcon aria-hidden className={cn("mt-0.5 size-4 shrink-0", mine ? "text-foreground" : "text-warning")} />
          <div className="flex min-w-0 flex-col gap-0.5">
            <p className="font-medium text-pretty">
              Taken over by {mine ? "you" : <Who actor={holder.by} />}. The factory starts nothing on its own.
            </p>
            <p className="text-xs text-muted-foreground">
              Since <LocalTime iso={holder.since} className="tabular-nums" />
              {mine ? ". Steer, answer and merge it from this page, then hand it back." : ". Only they can steer, answer or merge it. Stop stays open to everyone."}
            </p>
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-start justify-end gap-2">
          {can.takeOver === "force" ? <TakeOverButton job={job} offer={can.takeOver} holder={holder} /> : null}
          {handing ? <HandBackButton job={job} acts={acts} holder={holder.by} forced={can.handBack === "force"} /> : null}
        </div>
      </div>
      {can.handBack !== true && can.handBack !== "force" && can.handBack.no === "command_open" ? <Reason no={can.handBack} className="sm:text-right" /> : null}
      {notice ? (
        <div className="text-xs">
          <CommandsNotice text={notice} />
        </div>
      ) : null}
    </section>
  );
}

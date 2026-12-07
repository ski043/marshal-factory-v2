"use client";

import type { BoardCard as Card } from "@factory/core";
import { CircleCheckIcon, CircleDashedIcon, CircleMinusIcon, CircleXIcon, EyeIcon, GitMergeIcon, GitPullRequestClosedIcon, GitPullRequestIcon, HandIcon, ListChecksIcon, MessageCircleQuestionIcon, TriangleAlertIcon, Undo2Icon } from "lucide-react";
import { motion } from "motion/react";
import Link from "next/link";
import { Who } from "@/components/activity/actor-names";
import { useMe } from "@/components/me";
import { Spinner } from "@/components/ui/spinner";
import { WaitingForSlot } from "@/components/waiting-for-slot";
import { jobPath } from "../../jobs/paths";
import { PR_FAILURE_HINTS, StoredPrFailure } from "@factory/events";
import { costText, formatElapsed, formatUsd, outcomeText } from "../../live/format";

/** How long a card that just changed stage stays highlighted. */
const ARRIVAL_MS = 2_400;

const CARD_MOVE = { type: "spring", stiffness: 500, damping: 40 } as const;

function TakenOver({ by }: { by: string }) {
  const mine = useMe().actor === by;
  return (
    <p className="flex w-fit max-w-full items-center gap-1 rounded-sm bg-muted px-1.5 py-px text-xs font-medium text-foreground">
      <HandIcon aria-hidden className="size-3 shrink-0" />
      <span className="truncate">Taken over by {mine ? "you" : <Who actor={by} className="" />}</span>
    </p>
  );
}

function Attention({ card }: { card: Card }) {
  const attention = card.attention;
  if (!attention) return null;
  if (attention.kind === "failed") return <p className="line-clamp-2 text-xs text-destructive">{outcomeText(attention.outcome, card.repo)}</p>;
  if (attention.kind === "slot") return <WaitingForSlot />;
  if (attention.kind === "stopping") {
    return (
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground" aria-live="polite">
        <Spinner className="size-3" />
        Stopping
      </p>
    );
  }
  if (attention.kind === "interrupted") return <p className="text-xs text-muted-foreground">Interrupted. Send a message to continue.</p>;
  if (attention.kind === "closed") {
    return (
      <p className="flex items-center gap-1 text-xs text-muted-foreground">
        <GitPullRequestClosedIcon aria-hidden className="size-3 shrink-0" />
        Closed on GitHub
      </p>
    );
  }
  if (attention.kind === "handover") return <p className="line-clamp-2 text-xs text-warning">{attention.reason}</p>;
  if (attention.kind === "would_merge") {
    return (
      <p className="flex items-center gap-1 text-xs text-success">
        <GitMergeIcon aria-hidden className="size-3 shrink-0" />
        Would merge
      </p>
    );
  }
  if (attention.kind === "merging") {
    return (
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground" aria-live="polite">
        <Spinner className="size-3" />
        Merging
      </p>
    );
  }
  if (attention.kind === "watching") {
    return (
      <p className="flex items-center gap-1 text-xs text-muted-foreground">
        <EyeIcon aria-hidden className="size-3 shrink-0" />
        Watching main until {attention.until.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
      </p>
    );
  }
  if (attention.kind === "reverting") {
    return (
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground" aria-live="polite">
        <Spinner className="size-3" />
        Reverting
      </p>
    );
  }
  if (attention.kind === "reverted") {
    return (
      <p className="flex items-center gap-1 text-xs text-warning">
        <Undo2Icon aria-hidden className="size-3 shrink-0" />
        Reverted #{attention.number}
      </p>
    );
  }
  if (attention.kind === "revert_failed") {
    return (
      <p className="flex gap-1 text-xs text-destructive">
        <TriangleAlertIcon aria-hidden className="mt-px size-3 shrink-0" />
        <span className="line-clamp-2">Main is red; the revert failed</span>
      </p>
    );
  }
  if (attention.kind === "red_preexisting") return <p className="text-xs text-muted-foreground">Main was already red before this merge</p>;
  if (attention.kind === "question") {
    return (
      <p className="flex gap-1 text-xs text-warning">
        <MessageCircleQuestionIcon aria-hidden className="mt-px size-3 shrink-0" />
        <span className="line-clamp-2">{attention.text}</span>
      </p>
    );
  }
  if (attention.kind === "taken_over") return <TakenOver by={attention.by} />;
  const reason = StoredPrFailure.safeParse(attention.reason);
  return <p className="line-clamp-2 text-xs text-warning">{reason.success ? PR_FAILURE_HINTS[reason.data] : "The PR could not be opened."}</p>;
}

function Ci({ ci }: { ci: Card["ci"] }) {
  if (!ci) return null;
  if (ci.state === "running") {
    return (
      <p className="flex items-center gap-1 text-xs text-muted-foreground">
        <CircleDashedIcon aria-hidden className="size-3 shrink-0 animate-spin [animation-duration:3s] motion-reduce:animate-none" />
        CI running
      </p>
    );
  }
  if (ci.state === "passed") {
    return (
      <p className="flex items-center gap-1 text-xs text-success">
        <CircleCheckIcon aria-hidden className="size-3 shrink-0" />
        CI passed
      </p>
    );
  }
  if (ci.state === "failed") {
    return (
      <p className="flex items-center gap-1 text-xs text-destructive">
        <CircleXIcon aria-hidden className="size-3 shrink-0" />
        <span className="truncate">CI failed: {ci.names.join(", ")}</span>
      </p>
    );
  }
  return (
    <p className="flex items-center gap-1 text-xs text-muted-foreground">
      <CircleMinusIcon aria-hidden className="size-3 shrink-0" />
      No CI ran on this repo
    </p>
  );
}

const EVIDENCE_TONE = { success: "text-success", destructive: "text-destructive", warning: "text-warning", muted: "text-muted-foreground" } as const;

function Evidence({ line }: { line: Card["evidence"] }) {
  if (!line) return null;
  return (
    <p className={`flex items-center gap-1 text-xs ${EVIDENCE_TONE[line.tone]}`} data-evidence={line.tone}>
      <ListChecksIcon aria-hidden className="size-3 shrink-0" />
      <span className="truncate">{line.text}</span>
    </p>
  );
}

export function BoardCard({ card, now, movedAt }: { card: Card; now: number | null; movedAt: number | undefined }) {
  const arriving = movedAt !== undefined && now !== null && now - movedAt < ARRIVAL_MS;
  return (
    <motion.li
      layout
      layoutId={card.id}
      initial={{ opacity: 0, scale: 0.97 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={{ opacity: 0, scale: 0.97, transition: { duration: 0.15 } }}
      transition={{ layout: CARD_MOVE, default: { duration: 0.2, ease: [0.23, 1, 0.32, 1] } }}
      data-job={card.id}
      data-stage={card.stage}
      className="group relative flex flex-col gap-1.5 rounded-lg border bg-card p-3 text-sm shadow-xs transition-[border-color,box-shadow] duration-200 hover:border-input hover:shadow-sm"
    >
      {arriving ? (
        <motion.span
          key={movedAt}
          aria-hidden
          initial={{ opacity: 1 }}
          animate={{ opacity: 0 }}
          transition={{ duration: ARRIVAL_MS / 1000, ease: "easeOut" }}
          className="pointer-events-none absolute -inset-px rounded-lg ring-2 ring-foreground/20"
        />
      ) : null}
      <Link href={jobPath(card.id)} aria-label={`Open ${card.title}`} className="absolute inset-0 rounded-lg focus-visible:outline-2 focus-visible:outline-offset-2" />
      <p className="line-clamp-2 font-medium leading-snug text-pretty">{card.title}</p>
      <p className="flex items-center gap-2 text-xs text-muted-foreground">
        <span className="truncate font-mono">{card.repo}</span>
        {card.attempt > 1 ? <span className="shrink-0 rounded-sm bg-muted px-1.5 py-px font-medium text-foreground">Attempt {card.attempt}</span> : null}
      </p>
      <Attention card={card} />
      <Ci ci={card.ci} />
      <Evidence line={card.evidence} />
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        {card.live?.state === "running" ? <Spinner className="size-3 shrink-0" aria-label="Working" /> : null}
        <span className="shrink-0 font-mono">{card.key}</span>
        <span className="shrink-0 tabular-nums" title="Time in this stage">
          {now === null ? "" : formatElapsed(now - card.stageAt.getTime())}
        </span>
        <span className="ms-auto flex shrink-0 items-center gap-2">
          <span className="tabular-nums" title={card.attempt > 1 ? "Every attempt's turns" : undefined}>
            {card.costUsd === null ? costText(null, card.harness) : `${formatUsd(card.costUsd)}${card.attempt > 1 ? " total" : ""}`}
          </span>
          {card.pr ? (
            <a
              href={card.pr.url}
              target="_blank"
              rel="noreferrer"
              className="relative z-10 inline-flex items-center gap-0.5 rounded-sm font-medium text-foreground underline-offset-2 hover:underline"
            >
              <GitPullRequestIcon className="size-3" aria-hidden />#{card.pr.number}
            </a>
          ) : null}
        </span>
      </div>
    </motion.li>
  );
}
